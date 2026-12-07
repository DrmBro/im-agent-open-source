/* 消息助理：按群 / 联系人左右分栏工作台、结论先行、会话分析归并、关注设置与单主动作处置。 */
'use strict';
(() => {
  const el = (id) => document.getElementById(id);
  const M = () => window.AssistantModel;
  const call = (r) => api().Assistant(r);
  const errorText = (e) => String(e?.message || e);
  const clock = (ms) => (ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
  const ago = (ms) => {
    if (!ms) return '';
    const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    return m < 60 ? `${m} 分钟` : m < 1440 ? `${Math.floor(m / 60)} 小时` : `${Math.floor(m / 1440)} 天`;
  };

  const FILTERS = [
    ['all', '全部'],
    ['attention', '待关注'],
    ['awaiting', '等待回复'],
    ['session', '已派发'],
    ['closed', '已处理'],
  ];

  let view = null;
  let allGroups = [];
  let visibleGroups = [];
  let selectedKey = '';
  let filter = 'all';
  let query = '';
  let onlyAttention = false;
  let otherCollapsed = false;
  let mobileDetail = false;
  let signature = '';
  let refreshAt = 0;
  let pending = false;
  let generation = 0;

  const expandedMessages = new Set();
  const expandedReasons = new Set();
  const expandedQuiet = new Set();
  const followupDrafts = new Map();
  let openFollowupId = '';

  const current = () => page === 'assistant';

  function show(error) {
    const box = el('assistant-error');
    box.hidden = !error;
    box.textContent = error ? '操作失败：' + errorText(error) : '';
  }

  function closeOpenMenus(except = null) {
    document.querySelectorAll('.assistant-menu[open]').forEach((menu) => {
      if (menu !== except) menu.open = false;
    });
  }

  document.addEventListener('click', (e) => {
    if (!current()) return;
    const hit = e.target?.closest?.('.assistant-menu');
    closeOpenMenus(hit || null);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && current()) closeOpenMenus();
  });

  function field(parent, label, value, set, { help = '', type = 'text', options = null } = {}) {
    const f = node('div', 'field');
    const lab = node('label', '', label);
    const input = node(options ? 'select' : 'input');
    input.id = 'assistant-' + crypto.randomUUID();
    lab.htmlFor = input.id;
    if (options) {
      for (const [v, t] of options) input.append(new Option(t, v));
    } else {
      input.type = type;
    }
    input.value = value ?? '';
    input.addEventListener(options ? 'change' : 'input', () => set(input.value));
    f.append(lab, input);
    if (help) f.append(node('small', '', help));
    parent.append(f);
    return input;
  }

  function check(parent, label, value, set, help = '') {
    const f = node('div', 'field');
    const row = node('div', 'toggle-line');
    const input = node('input');
    const lab = node('label', '', label);
    input.type = 'checkbox';
    input.checked = !!value;
    input.id = 'assistant-' + crypto.randomUUID();
    lab.htmlFor = input.id;
    input.onchange = () => set(input.checked);
    row.append(input, lab);
    f.append(row);
    if (help) f.append(node('small', '', help));
    parent.append(f);
  }

  function runAction(fn, confirm, label) {
    return task(async () => {
      closeOpenMenus();
      if (confirm && !(await confirmAction(confirm.title, confirm.message, { confirmText: label, danger: confirm.danger }))) {
        return;
      }
      try {
        await fn();
        show('');
      } catch (e) {
        show(e);
        throw e;
      }
      await refresh(true);
    });
  }

  function actionBtn(label, cls, fn, confirm) {
    const b = node('button', 'btn small ' + (cls || ''), label);
    b.type = 'button';
    b.onclick = () => runAction(fn, confirm, label);
    return b;
  }

  function menuBtn(label, fn, { danger = false, confirm = null } = {}) {
    const b = node('button', 'assistant-menu-item' + (danger ? ' danger' : ''), label);
    b.type = 'button';
    b.onclick = () => runAction(fn, confirm, label);
    return b;
  }

  // 内部分析始终只读；只有用户明确点击整理时才生成钉钉对外正文。
  function createExternalReplyControls(editorHost, request, send, primary = true) {
    const openBtn = node('button', 'btn small' + (primary ? ' primary' : ''), '整理钉钉回复');
    openBtn.type = 'button';
    openBtn.onclick = () => task(async () => {
      try {
        const result = await call({ ...request, action: 'compose' });
        const box = node('div', 'assistant-external');
        const lab = node('div', 'assistant-conclusion-label', '钉钉对外正文（可编辑后发送）');
        const textarea = node('textarea', 'assistant-reply');
        textarea.rows = 4;
        textarea.value = result.text || '';
        textarea.maxLength = 4000;
        textarea.setAttribute('aria-label', '钉钉发送正文');
        const row = node('div', 'assistant-editor-actions');
        const deliver = actionBtn('发送到钉钉', 'primary', async () => {
          await send(textarea.value);
          editorHost.replaceChildren();
        });
        const cancel = node('button', 'btn small', '取消');
        cancel.type = 'button';
        cancel.onclick = () => editorHost.replaceChildren();
        row.append(deliver, cancel);
        box.append(lab, textarea, row);
        editorHost.replaceChildren(box);
        requestAnimationFrame(() => textarea.focus());
      } catch (e) {
        show(e);
      }
    });
    return openBtn;
  }

  function renderStatus() {
    const s = el('assistant-status');
    s.replaceChildren();
    const set = view?.settings || {};
    const text = set.enabled ? (view.status || '等待首轮拉取') : '未开启，请在设置中开启并选择关注的群和人';
    s.append(node('span', 'dot' + (set.enabled ? ' on' : '')), node('span', '', text));
    if (view?.last_run) s.append(node('span', 'muted', '上次 ' + new Date(view.last_run * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
    if (view?.pending) s.append(node('span', 'chip info', '待分析 ' + view.pending));
    if (view?.match_stats) s.append(node('span', 'muted', view.match_stats));
    if (set.model) s.append(node('span', 'chip accent', set.model));
  }

  function renderFilters() {
    const box = el('assistant-filters');
    const counts = M().summarizeCounts(allGroups);
    box.replaceChildren();
    for (const [key, name] of FILTERS) {
      const b = node('button', 'assistant-filter' + (filter === key ? ' selected' : ''));
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(filter === key));
      b.append(node('span', '', name), node('span', 'assistant-filter-count', String(counts[key] || 0)));
      b.onclick = () => {
        filter = key;
        mobileDetail = false;
        renderWorkspace(true);
      };
      box.append(b);
    }
    const onlyToggle = el('assistant-only-attention');
    if (onlyToggle) onlyToggle.checked = onlyAttention;
  }

  function renderConvRow(g) {
    const btn = node('button', 'assistant-conv' + (g.key === selectedKey ? ' selected' : '') + (g.attention ? '' : ' quiet'));
    btn.type = 'button';
    btn.dataset.key = g.key;
    btn.setAttribute('aria-current', g.key === selectedKey ? 'true' : 'false');

    const top = node('div', 'assistant-conv-top');
    top.append(
      node('span', 'assistant-kind-tag' + (g.kind === 'direct' ? ' direct' : ''), g.kind === 'group' ? '群' : '私'),
      node('span', 'assistant-conv-name', g.name),
      node('time', 'assistant-conv-time', clock(g.latestMs)),
    );
    btn.append(top);

    if (g.preview) {
      btn.append(node('div', 'assistant-conv-preview', g.preview));
    }

    const badges = M().conversationBadges(g);
    if (badges.length) {
      const row = node('div', 'assistant-conv-badges');
      for (const b of badges) row.append(node('span', 'chip ' + b.tone, b.text));
      btn.append(row);
    }

    btn.onclick = () => {
      selectedKey = g.key;
      mobileDetail = true;
      renderWorkspace(true);
    };
    return btn;
  }

  function renderConversations() {
    const box = el('assistant-conversations');
    box.replaceChildren();

    if (!visibleGroups.length) {
      const msg = !view?.settings?.enabled
        ? '开启消息助理后，这里会按群和联系人展示今日动态。'
        : query.trim()
          ? '没有匹配的群、联系人或事项。'
          : onlyAttention || filter === 'attention'
            ? '当前没有需要你立即关注的对话。'
            : '今天这个筛选下还没有动态。';
      box.append(node('div', 'assistant-empty-state', msg));
      return;
    }

    const attentionGroups = visibleGroups.filter((g) => g.attention);
    const otherGroups = visibleGroups.filter((g) => !g.attention);

    if (attentionGroups.length) {
      const head = node('div', 'assistant-section-head');
      const left = node('span', 'section-left');
      left.append(node('span', 'assistant-section-dot'), node('span', '', `需要关注 (${attentionGroups.length})`));
      head.append(left);
      box.append(head);
      for (const g of attentionGroups) box.append(renderConvRow(g));
    }

    if (otherGroups.length) {
      if (attentionGroups.length) {
        const head = node('button', 'assistant-section-head');
        head.type = 'button';
        head.setAttribute('aria-expanded', String(!otherCollapsed));
        const left = node('span', 'section-left');
        left.append(node('span', 'assistant-section-caret', '▾'), node('span', '', `其他动态 (${otherGroups.length})`));
        head.append(left);
        head.onclick = () => {
          otherCollapsed = !otherCollapsed;
          renderConversations();
        };
        box.append(head);
        if (!otherCollapsed) {
          for (const g of otherGroups) box.append(renderConvRow(g));
        }
      } else {
        const head = node('div', 'assistant-section-head');
        head.append(node('span', 'section-left', `今日动态 (${otherGroups.length})`));
        box.append(head);
        for (const g of otherGroups) box.append(renderConvRow(g));
      }
    }
  }

  function renderEmbeddedReview(r, parent) {
    const block = node('div', 'assistant-conclusion' + (r.state === 'unknown' || r.state === 'failed' ? ' warn' : ''));
    const labelRow = node('div', 'assistant-conclusion-label');
    labelRow.append(
      node('span', '', '会话分析结果 · ' + (M().REVIEW_STATE_NAMES[r.state] || r.state)),
      node('span', 'muted', '会话 ' + (r.thread_id || '').slice(0, 10)),
    );
    block.append(labelRow);

    if (r.draft) block.append(node('p', 'assistant-conclusion-body', r.draft));
    if (r.reason) block.append(node('p', 'assistant-conclusion-sub', '说明：' + r.reason));

    if (['approved', 'sending', 'sent'].includes(r.state)) {
      if (r.approved_text) block.append(node('p', 'assistant-conclusion-sub', '已确认正文：' + r.approved_text));
      if (r.receipts) block.append(node('p', 'muted', '回执 ' + r.receipts));
      parent.append(block);
      return false;
    }
    if (r.state === 'unknown') {
      block.append(node('p', 'notice warning', '发送结果不确定，请先到钉钉核对；不会自动重发。'));
      parent.append(block);
      return false;
    }

    const editorHost = node('div');
    const reviewAct = (kind, text = '') => call({ action: 'review', review: { event_id: r.event_id, version: r.version, action: kind, text } });
    const actions = node('div', 'assistant-card-actions');
    if (r.can_send) {
      actions.append(createExternalReplyControls(editorHost, { review: { event_id: r.event_id } }, (text) => reviewAct('send', text), true));
    }
    actions.append(
      actionBtn('我已自行回复', '', () => reviewAct('manual')),
      actionBtn('忽略', '', () => reviewAct('ignored')),
    );
    block.append(editorHost, actions);
    parent.append(block);
    return true;
  }

  function renderItemMenu(x, shownInBar) {
    const menu = node('details', 'assistant-menu');
    const sum = node('summary', '', '⋯');
    sum.setAttribute('aria-label', '更多操作');
    sum.onclick = () => closeOpenMenus(menu);
    const pop = node('div', 'assistant-menu-popover');
    let hasItem = false;

    const add = (elItem) => {
      pop.append(elItem);
      hasItem = true;
    };

    if (!x.awaiting && x.state !== 'ignored') {
      add(menuBtn('标记为等待回复', () => call({ action: 'await', id: x.id })));
    }
    if (x.state === 'open' && !shownInBar.has('session')) {
      add(menuBtn(x.session_error ? '重试派发会话' : '派发会话处理', () => call({ action: 'session', id: x.id })));
    }
    if (x.state === 'open' && !shownInBar.has('done')) {
      add(menuBtn('标记已处理', () => call({ action: 'done', id: x.id })));
    }
    if (x.state === 'open') {
      add(menuBtn('忽略此事项', () => call({ action: 'ignored', id: x.id }), { danger: true }));
    }
    if ((x.state === 'done' || x.state === 'ignored') && !shownInBar.has('open')) {
      add(menuBtn('重新打开', () => call({ action: 'open', id: x.id })));
    }
    if (x.category === 'auto_reply' && x.reply_state === 'unknown' && !shownInBar.has('reply_reset')) {
      add(menuBtn('已核对未送达，允许重发', () => call({ action: 'reply_reset', id: x.id }), {
        confirm: { title: '确认未送达？', message: '请先到钉钉确认对方没有收到，否则重发可能造成重复。' },
      }));
    }

    if (x.state !== 'session') {
      if (hasItem) pop.append(node('div', 'assistant-menu-sep'));
      pop.append(node('div', 'assistant-menu-label', '纠正分类'));
      for (const k of ['need_me', 'auto_reply', 'no_reply']) {
        if (k === x.category) continue;
        add(menuBtn('改为「' + M().CATEGORY_NAMES[k] + '」', async () => {
          await call({ action: 'recategorize', id: x.id, category: k });
          note('已改分类，助理会参考你的纠正。');
        }));
      }
    }

    if (!hasItem) return null;
    menu.append(sum, pop);
    return menu;
  }

  function renderFoldSection(x, card) {
    const hasMessages = (x.messages || []).length > 0;
    const hasReason = Boolean(x.reason) || (x.batches || []).length > 0;
    if (!hasMessages && !hasReason) return;

    const bar = node('div', 'assistant-fold-bar');
    const panelHost = node('div');

    const drawPanels = () => {
      panelHost.replaceChildren();
      if (hasMessages && expandedMessages.has(x.id)) {
        const panel = node('div', 'assistant-fold-panel');
        for (const m of x.messages || []) {
          const row = node('div', 'assistant-message' + (m.self ? ' self' : ''));
          row.append(
            node('span', 'assistant-sender', (m.self ? '我' : m.sender_name || '未知') + ' · ' + clock(m.created_ms)),
            node('span', 'assistant-text', m.text || ''),
          );
          if (m.quoted) row.append(node('span', 'muted', '引用：' + m.quoted));
          panel.append(row);
        }
        panelHost.append(panel);
      }
      if (hasReason && expandedReasons.has(x.id)) {
        const panel = node('div', 'assistant-fold-panel');
        if (x.reason) panel.append(node('p', 'assistant-reason-text', '判断依据：' + x.reason));
        for (const batch of x.batches || []) {
          const wrap = node('div', 'assistant-batch-row');
          wrap.append(node('div', 'assistant-conclusion-label', `补充批次 · ${batch.message_ids.length} 条 · ${batch.state}`));
          for (const id of batch.message_ids || []) {
            const m = (x.messages || []).find((v) => v.message_id === id);
            wrap.append(node('p', 'muted', m ? `${clock(m.created_ms)} · ${m.sender_name} · ${m.text}` : id));
          }
          panel.append(wrap);
        }
        panelHost.append(panel);
      }
    };

    if (hasMessages) {
      const btn = node('button', 'assistant-fold-btn');
      btn.type = 'button';
      const syncMsgBtn = () => {
        const on = expandedMessages.has(x.id);
        btn.setAttribute('aria-expanded', String(on));
        btn.textContent = `${on ? '▾' : '▸'} 原消息 (${x.messages.length})`;
      };
      syncMsgBtn();
      btn.onclick = () => {
        if (expandedMessages.has(x.id)) expandedMessages.delete(x.id);
        else expandedMessages.add(x.id);
        syncMsgBtn();
        drawPanels();
      };
      bar.append(btn);
    }

    if (hasReason) {
      const btn = node('button', 'assistant-fold-btn');
      btn.type = 'button';
      const syncReasonBtn = () => {
        const on = expandedReasons.has(x.id);
        btn.setAttribute('aria-expanded', String(on));
        btn.textContent = `${on ? '▾' : '▸'} 判断依据`;
      };
      syncReasonBtn();
      btn.onclick = () => {
        if (expandedReasons.has(x.id)) expandedReasons.delete(x.id);
        else expandedReasons.add(x.id);
        syncReasonBtn();
        drawPanels();
      };
      bar.append(btn);
    }

    drawPanels();
    card.append(bar, panelHost);
  }

  function renderFollowupEditor(x, host) {
    host.replaceChildren();
    if (openFollowupId !== x.id) return;
    const box = node('div', 'assistant-followup-editor');
    box.append(node('div', 'assistant-conclusion-label', '发送催办（以你的钉钉身份发送并重新计时）'));
    const textarea = node('textarea', 'assistant-reply');
    textarea.rows = 2;
    textarea.maxLength = 4000;
    textarea.placeholder = '例如：方便的话今天给我一下进度？';
    textarea.value = followupDrafts.get(x.id) || '';
    textarea.setAttribute('aria-label', '催办内容');
    textarea.oninput = () => followupDrafts.set(x.id, textarea.value);

    const row = node('div', 'assistant-editor-actions');
    const sendBtn = node('button', 'btn small primary', '发送催办');
    sendBtn.type = 'button';
    sendBtn.onclick = () => {
      if (!textarea.value.trim()) {
        show(new Error('请填写催办内容'));
        textarea.focus();
        return;
      }
      return runAction(async () => {
        await call({ action: 'followup', id: x.id, text: textarea.value });
        followupDrafts.delete(x.id);
        openFollowupId = '';
      }, {
        title: '发送催办？',
        message: `将以你的钉钉身份发送到「${x.chat_name || x.conversation}」，并重新开始计时：\n\n${(textarea.value || '').slice(0, 500)}`,
      }, '发送催办');
    };

    const cancel = node('button', 'btn small', '取消');
    cancel.type = 'button';
    cancel.onclick = () => {
      openFollowupId = '';
      host.replaceChildren();
    };
    row.append(sendBtn, cancel);
    box.append(textarea, row);
    host.append(box);
    requestAnimationFrame(() => textarea.focus());
  }

  function renderItemCard(x) {
    const meta = M().itemStatusMeta(x, x.reviews || []);
    const card = node('article', 'assistant-card tone-' + meta.tone);
    const shownInBar = new Set();

    const head = node('div', 'assistant-card-head');
    const statusLabel = x.awaiting && x.state !== 'ignored' && x.awaiting_since
      ? `${meta.label} ${ago(x.awaiting_since)}`
      : meta.label;
    head.append(node('span', 'chip ' + meta.tone, statusLabel), node('strong', 'assistant-card-title', x.title || '未命名事项'));
    if (x.complex) head.append(node('span', 'chip warn', '复杂'));
    head.append(node('time', 'assistant-card-time', clock(x.updated_ms)));
    card.append(head);

    if (x.summary) card.append(node('p', 'assistant-summary', x.summary));

    // 自动回复结论区
    if (x.category === 'auto_reply' && x.state !== 'session' && (x.reply || x.reply_state || x.sent_body)) {
      const block = node('div', 'assistant-conclusion info');
      const stateText = x.reply_state ? (M().REPLY_STATE_NAMES[x.reply_state] || x.reply_state) : '';
      const lab = node('div', 'assistant-conclusion-label');
      lab.append(node('span', '', '助理建议结论'), stateText ? node('span', 'muted', stateText) : node('span'));
      block.append(lab);
      if (x.reply) block.append(node('p', 'assistant-conclusion-body', x.reply));
      if (x.reply_error) block.append(node('p', 'notice warning', x.reply_error));
      if (x.reply_receipt) block.append(node('p', 'muted', '回执 ' + x.reply_receipt));
      if (x.sent_body) block.append(node('p', 'assistant-conclusion-sub', '已发对外正文：' + x.sent_body));
      card.append(block);
    }

    // 关联的会话分析结果直接内嵌展示
    let hasEmbeddedReviewActions = false;
    for (const r of x.reviews || []) {
      if (renderEmbeddedReview(r, card)) hasEmbeddedReviewActions = true;
    }

    // 会话派发状态条
    if (x.state === 'session') {
      const label = x.thread_status === 'active'
        ? '已派发独立会话'
        : x.thread_status === 'archived'
          ? '原会话已归档'
          : x.thread_status === 'closing'
            ? '原会话正在归档'
            : '原会话不可用';
      const bar = node('div', 'assistant-session-bar');
      bar.append(
        node('span', '', `${label} · ${(x.thread_id || '').slice(0, 12)}`),
        x.queued ? node('span', 'chip warn', `待补充 ${x.queued} 条`) : node('span'),
      );
      card.append(bar);
    } else if (x.state === 'open' && x.session_error) {
      card.append(node('p', 'notice warning', '派发会话失败：' + x.session_error));
    }

    // 折叠区：原消息 + 判断依据
    renderFoldSection(x, card);

    // 按需展开的编辑器宿主
    const editorHost = node('div');
    const followupHost = node('div');
    card.append(editorHost, followupHost);
    if (x.awaiting && openFollowupId === x.id) renderFollowupEditor(x, followupHost);

    // 行动区：每张卡最多 1 个主按钮（.primary），其余低频操作放进「···」
    const actions = node('div', 'assistant-card-actions');
    const allowPrimary = !hasEmbeddedReviewActions;

    if (x.awaiting && x.state !== 'ignored') {
      const followBtn = node('button', 'btn small' + (allowPrimary ? ' primary' : ''), '发催办');
      followBtn.type = 'button';
      followBtn.onclick = () => {
        openFollowupId = openFollowupId === x.id ? '' : x.id;
        renderFollowupEditor(x, followupHost);
      };
      actions.append(followBtn, actionBtn('不用等了', '', () => call({ action: 'unawait', id: x.id })));
    } else if (x.category === 'auto_reply' && x.state !== 'session' && (!x.reply_state || x.reply_state === 'failed')) {
      actions.append(createExternalReplyControls(editorHost, { id: x.id }, (text) => call({ action: 'reply', id: x.id, text }), allowPrimary));
      if (x.state === 'open') {
        shownInBar.add('done');
        actions.append(actionBtn('标记已处理', '', () => call({ action: 'done', id: x.id })));
      }
    } else if (x.category === 'auto_reply' && x.reply_state === 'unknown') {
      shownInBar.add('reply_reset');
      actions.append(actionBtn('已核对未送达，允许重发', allowPrimary ? 'primary' : '', () => call({ action: 'reply_reset', id: x.id }), {
        title: '确认未送达？',
        message: '请先到钉钉确认对方没有收到，否则重发可能造成重复。',
      }));
    } else if (x.state === 'session') {
      if (x.queued && x.thread_status === 'active') {
        actions.append(actionBtn('合并补充到原会话', allowPrimary ? 'primary' : '', () => call({ action: 'supplement', id: x.id, through: x.queue_through })));
      } else if (x.queued && x.thread_status === 'archived') {
        actions.append(actionBtn('重新派发并补充', allowPrimary ? 'primary' : '', () => call({ action: 'redispatch', id: x.id, thread: x.thread_id, through: x.queue_through })));
      }
    } else if (x.state === 'open') {
      shownInBar.add('done');
      shownInBar.add('session');
      actions.append(
        actionBtn('标记已处理', allowPrimary ? 'primary' : '', () => call({ action: 'done', id: x.id })),
        actionBtn(x.session_error ? '重试派发会话' : '派发会话处理', '', () => call({ action: 'session', id: x.id })),
      );
    } else {
      shownInBar.add('open');
      actions.append(actionBtn('重新打开', '', () => call({ action: 'open', id: x.id })));
    }

    if (actions.children.length) card.append(actions);

    const menu = renderItemMenu(x, shownInBar);
    if (menu) head.append(menu);

    return card;
  }

  function renderStandaloneReviewCard(r) {
    const tone = r.state === 'failed' || r.state === 'unknown'
      ? 'danger'
      : ['sent', 'manual'].includes(r.state)
        ? 'ok'
        : r.state === 'ignored'
          ? 'muted'
          : 'accent';
    const card = node('article', 'assistant-card tone-' + tone);
    const head = node('div', 'assistant-card-head');
    head.append(
      node('span', 'chip ' + tone, M().REVIEW_STATE_NAMES[r.state] || '待审核'),
      node('strong', 'assistant-card-title', '会话分析结果'),
      node('time', 'assistant-card-time', clock(r.updated_at > 1e12 ? r.updated_at : r.updated_at * 1000)),
    );
    card.append(head);

    if (r.draft) {
      const block = node('div', 'assistant-conclusion');
      block.append(
        node('div', 'assistant-conclusion-label', `${r.peer_name || r.peer || '对方'} · 会话 ${(r.thread_id || '').slice(0, 12)}`),
        node('p', 'assistant-conclusion-body', r.draft),
      );
      card.append(block);
    }

    const foldId = 'rev:' + r.event_id;
    if (r.input || r.reason) {
      const bar = node('div', 'assistant-fold-bar');
      const host = node('div');
      const draw = () => {
        host.replaceChildren();
        if (r.input && expandedMessages.has(foldId)) {
          const p = node('div', 'assistant-fold-panel');
          p.append(node('p', 'assistant-reason-text', r.input));
          host.append(p);
        }
        if (r.reason && expandedReasons.has(foldId)) {
          const p = node('div', 'assistant-fold-panel');
          p.append(node('p', 'assistant-reason-text', '判断依据：' + r.reason));
          host.append(p);
        }
      };
      if (r.input) {
        const b = node('button', 'assistant-fold-btn');
        b.type = 'button';
        const sync = () => {
          const on = expandedMessages.has(foldId);
          b.setAttribute('aria-expanded', String(on));
          b.textContent = `${on ? '▾' : '▸'} 原始消息`;
        };
        sync();
        b.onclick = () => {
          if (expandedMessages.has(foldId)) expandedMessages.delete(foldId);
          else expandedMessages.add(foldId);
          sync();
          draw();
        };
        bar.append(b);
      }
      if (r.reason) {
        const b = node('button', 'assistant-fold-btn');
        b.type = 'button';
        const sync = () => {
          const on = expandedReasons.has(foldId);
          b.setAttribute('aria-expanded', String(on));
          b.textContent = `${on ? '▾' : '▸'} 判断依据`;
        };
        sync();
        b.onclick = () => {
          if (expandedReasons.has(foldId)) expandedReasons.delete(foldId);
          else expandedReasons.add(foldId);
          sync();
          draw();
        };
        bar.append(b);
      }
      draw();
      card.append(bar, host);
    }

    if (['approved', 'sending', 'sent'].includes(r.state)) {
      if (r.approved_text) card.append(node('p', 'assistant-conclusion-sub', '已确认正文：' + r.approved_text));
      if (r.receipts) card.append(node('p', 'muted', '回执 ' + r.receipts));
      return card;
    }
    if (r.state === 'unknown') {
      card.append(node('p', 'notice warning', '发送结果不确定，请先到钉钉核对；不会自动重发。'));
      return card;
    }

    const editorHost = node('div');
    const actions = node('div', 'assistant-card-actions');
    const reviewAct = (kind, text = '') => call({ action: 'review', review: { event_id: r.event_id, version: r.version, action: kind, text } });
    if (r.can_send) {
      actions.append(createExternalReplyControls(editorHost, { review: { event_id: r.event_id } }, (text) => reviewAct('send', text), true));
    }
    actions.append(
      actionBtn('我已自行回复', '', () => reviewAct('manual')),
      actionBtn('忽略', '', () => reviewAct('ignored')),
    );
    card.append(editorHost, actions);
    return card;
  }

  function renderDetail() {
    const pane = el('assistant-detail');
    pane.replaceChildren();
    const g = visibleGroups.find((x) => x.key === selectedKey);
    if (!g) {
      const msg = visibleGroups.length
        ? '在左侧选择一个群或联系人，查看今天的事项与结论。'
        : !view?.settings?.enabled
          ? '在上方开启消息助理并添加关注的群和人后，这里会按对话整理今日动态。'
          : '当前筛选下没有需要查看的对话。';
      pane.append(node('div', 'assistant-empty-state', msg));
      return;
    }

    const head = node('div', 'assistant-detail-head');
    const titleWrap = node('div', 'assistant-detail-title');
    const backBtn = node('button', 'btn small assistant-back-btn', '← 列表');
    backBtn.type = 'button';
    backBtn.onclick = () => {
      mobileDetail = false;
      el('assistant-workspace').classList.remove('mobile-detail');
    };
    titleWrap.append(
      backBtn,
      node('span', 'chip' + (g.kind === 'group' ? '' : ' accent'), g.kind === 'group' ? '群聊' : '单聊'),
      node('h2', '', g.name),
    );
    const metaParts = [];
    if (g.attentionCount > 0) metaParts.push(`${g.attentionCount} 项待关注`);
    if (g.counts.awaiting > 0) metaParts.push(`${g.counts.awaiting} 项等回复`);
    const totalCount = g.items.length + g.standaloneReviews.length;
    metaParts.push(`共 ${totalCount} 项`);
    head.append(titleWrap, node('span', 'assistant-detail-meta', metaParts.join(' · ')));
    pane.append(head);

    const body = node('div', 'assistant-detail-body');
    const { standaloneReviews, primaryItems, quietItems } = M().partitionConversationEntries(g, filter);

    for (const r of standaloneReviews) body.append(renderStandaloneReviewCard(r));
    for (const item of primaryItems) body.append(renderItemCard(item));

    if (!standaloneReviews.length && !primaryItems.length && !quietItems.length) {
      body.append(node('div', 'assistant-empty-state', '该对话在当前筛选下没有匹配事项。'));
    }

    if (quietItems.length) {
      if (filter === 'closed' || (!standaloneReviews.length && !primaryItems.length)) {
        for (const item of quietItems) body.append(renderItemCard(item));
      } else {
        const fold = node('details', 'assistant-quiet-fold');
        fold.open = expandedQuiet.has(g.key);
        fold.ontoggle = () => {
          if (fold.open) expandedQuiet.add(g.key);
          else expandedQuiet.delete(g.key);
        };
        fold.append(node('summary', '', `仅知会 / 已处理 (${quietItems.length})`));
        const list = node('div', 'assistant-quiet-list');
        for (const item of quietItems) list.append(renderItemCard(item));
        fold.append(list);
        body.append(fold);
      }
    }

    pane.append(body);
  }

  function renderWorkspace(force = false) {
    if (!view) return;
    allGroups = M().buildConversations(view);
    visibleGroups = M().filterConversations(allGroups, { filter, query, onlyAttention });
    if (!visibleGroups.some((g) => g.key === selectedKey)) {
      selectedKey = visibleGroups[0]?.key || '';
    }
    const ws = el('assistant-workspace');
    if (ws) ws.classList.toggle('mobile-detail', Boolean(mobileDetail && selectedKey));

    renderFilters();
    renderConversations();
    renderDetail();
    if (force) signature = computeSignature();
  }

  function renderCursors() {
    const box = el('assistant-cursors');
    const summary = el('assistant-sources-summary');
    const cursors = view?.cursors || [];
    const errors = cursors.filter((c) => c.error).length;
    if (summary) {
      summary.textContent = cursors.length
        ? `今日拉取记录 (${cursors.length}${errors ? ` · ${errors} 异常` : ''})`
        : '今日拉取记录';
    }
    box.replaceChildren();
    for (const c of cursors) {
      box.append(node('p', c.error ? 'notice warning' : 'muted', `${c.name || c.conversation} · ${c.kind === 'group' ? '群' : c.kind === 'direct' ? '单聊' : '@我'} · 读到 ${clock(c.since_ms)} · ${new Date(c.pulled_at * 1000).toLocaleTimeString()}${c.error ? ' · ' + c.error : ''}`));
    }
    if (!box.children.length) box.append(node('p', 'muted', '今天还没有拉取记录。'));
  }

  function targetList(title, list, { search, placeholder, recent }) {
    const wrap = node('div', 'field');
    wrap.append(node('span', '', title));
    const chips = node('div', 'assistant-chips');
    const draw = () => {
      chips.replaceChildren();
      for (const t of list) {
        const c = node('span', 'chip accent', t.name || t.id);
        const x = node('button', 'chip-remove', '×');
        x.type = 'button';
        x.setAttribute('aria-label', '移除 ' + (t.name || t.id));
        x.onclick = () => {
          list.splice(list.indexOf(t), 1);
          draw();
        };
        c.append(x);
        chips.append(c);
      }
      if (!list.length) chips.append(node('span', 'muted', '尚未添加'));
    };
    draw();
    wrap.append(chips);
    const row = node('div', 'assistant-search');
    const input = node('input');
    const go = node('button', 'btn small', '搜索');
    const results = node('div', 'assistant-results');
    input.type = 'search';
    input.placeholder = placeholder;
    go.type = 'button';
    row.append(input, go);
    const pick = (t) => {
      if (!list.some((x) => x.id === t.id)) list.push({ id: t.id, name: t.name });
      draw();
    };
    let request = 0;
    const run = async (fn) => {
      const version = ++request;
      results.replaceChildren(node('p', 'muted', '正在读取…'));
      try {
        const rows = await fn();
        if (version !== request) return;
        results.replaceChildren();
        for (const r of rows) {
          const b = node('button', 'btn small', r.name + (r.title ? ' · ' + r.title : ''));
          b.type = 'button';
          b.onclick = () => pick(r);
          results.append(b);
        }
        if (!rows.length) results.append(node('p', 'muted', '没有结果'));
      } catch (e) {
        if (version === request) results.replaceChildren(node('p', 'notice warning', errorText(e)));
      }
    };
    if (recent) {
      const r = node('button', 'btn small', '今天活跃的群');
      r.type = 'button';
      r.onclick = () => run(recent);
      row.append(r);
    }
    go.onclick = () => run(() => search(input.value));
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        go.click();
      }
    };
    wrap.append(row, results);
    return wrap;
  }

  function renderSettings() {
    const box = el('assistant-settings');
    box.replaceChildren();
    const s = structuredClone(view?.settings || {});
    s.people ||= [];
    s.groups ||= [];
    box.append(node('h3', '', '消息助理设置'), node('p', 'muted', '设置保存在本机业务数据库，保存后立即生效，无需重启桥接。'));
    const grid = node('div', 'form-panel');
    check(grid, '开启消息助理', !!s.enabled, (v) => (s.enabled = v), '定时拉取今天（上海时间零点起）的新消息；更早的消息不会读取。');
    const conns = (snapshot?.config?.connections || []).filter((c) => c.type === 'dingtalk_personal');
    field(grid, '钉钉个人账号连接', s.connection || '', (v) => (s.connection = v), { options: [['', '自动选择'], ...conns.map((c) => [c.id, c.id])], help: '需要先在“IM 连接”完成 DWS 登录。' });
    const models = [['', '跟随 Codex 当前模型'], ...(view?.models || []).map((m) => [m, m])];
    if (s.model && !models.some((m) => m[0] === s.model)) models.push([s.model, s.model]);
    field(grid, '分析模型', s.model || '', (v) => (s.model = v), { options: models, help: '模型列表读取自 CC Switch 写入的 Codex 目录，直接调用当前供应商；切换 CC Switch 供应商后自动生效。' });
    field(grid, '拉取间隔（秒）', String(s.interval_seconds || 120), (v) => (s.interval_seconds = Number(v) || 120), { type: 'number', help: '30 至 3600 秒。收到实时消息时也会提前拉取。' });
    field(grid, '等待回复超时（小时）', String(s.await_hours || 4), (v) => (s.await_hours = Number(v) || 4), { type: 'number', help: '你问了别人、超过这个时间对方还没答复时，发一次本机通知并标红。等待中的会话跨天继续拉取（最多 7 天）。' });
    check(grid, '包含今天 @我 的群', s.mentions !== false, (v) => (s.mentions = v), '自动把今天 @你 的群加入拉取范围。');
    check(grid, '跳过机器人消息', s.skip_robots !== false, (v) => (s.skip_robots = v), '告警、通知类机器人消息不进入分析。');
    check(grid, '复杂事项自动派发会话', s.auto_session !== false, (v) => (s.auto_session = v), '“需要我处理”且需要多步工作的事项，优先复用 Codex 客户端正在处理同一事项的会话，没有匹配时创建新会话；分析结果先给你查看。');
    check(grid, '会话空闲时自动判断是否跟进', !!s.auto_deliver_idle, (v) => (s.auto_deliver_idle = v), '助理结合原会话进展判断对方是否补充了新问题或证据。需要继续处理时，把相关消息补充到原会话。');
    box.append(grid);
    box.append(targetList('关注的人（单聊）', s.people, { placeholder: '输入姓名搜索通讯录', search: async (q) => (await call({ action: 'search_people', query: q })).people || [] }));
    box.append(targetList('关注的群', s.groups, { placeholder: '输入群名搜索我加入的全部群', search: async (q) => (await call({ action: 'search_groups', query: q })).groups || [], recent: async () => (await call({ action: 'search_groups' })).groups || [] }));
    const rules = node('div', 'form-panel');
    for (const [key, label, help] of [
      ['profile', '我的背景（可选）', '例如职责、负责的系统、常见同事，帮助判断哪些需要你处理。'],
      ['rule_need_me', '“需要我处理”补充规则', ''],
      ['rule_auto_reply', '“已有结论”补充规则', ''],
      ['rule_no_reply', '“无需回复”补充规则', ''],
    ]) {
      const f = node('div', 'field');
      const t = node('textarea');
      f.append(node('span', '', label), t);
      t.rows = 2;
      t.maxLength = 2000;
      t.value = s[key] || '';
      t.oninput = () => (s[key] = t.value);
      if (help) f.append(node('small', '', help));
      rules.append(f);
    }
    box.append(node('h4', '', '分流规则（自然语言）'), rules);
    const saveRow = node('div', 'assistant-editor-actions');
    const save = node('button', 'btn primary', '保存设置');
    save.type = 'button';
    save.onclick = () => task(async () => {
      try {
        view = (await call({ action: 'save', settings: s })).view;
        show('');
        note('消息助理设置已保存。');
        box.hidden = true;
        signature = '';
        render(true);
      } catch (e) {
        show(e);
        throw e;
      }
    });
    const closeBtn = node('button', 'btn', '收起');
    closeBtn.type = 'button';
    closeBtn.onclick = () => (box.hidden = true);
    saveRow.append(save, closeBtn);
    box.append(saveRow);
  }

  function computeSignature() {
    return JSON.stringify([view?.items, view?.reviews, view?.batches, view?.cursors, filter, query, onlyAttention, selectedKey, otherCollapsed]);
  }

  function isInteracting() {
    if (document.querySelector('.assistant-external textarea')) return true;
    if (document.querySelector('.assistant-followup-editor textarea')) return true;
    if (document.querySelector('.assistant-menu[open]')) return true;
    if (document.activeElement?.classList?.contains('assistant-reply')) return true;
    return false;
  }

  function render(force = false) {
    if (!view) return;
    renderStatus();
    const next = computeSignature();
    if (!force && next === signature) return;
    if (!force && isInteracting()) return;
    signature = next;
    renderWorkspace(false);
    renderCursors();
  }

  async function refresh(force = false) {
    if (!current() || (pending && !force)) return;
    const request = ++generation;
    pending = true;
    try {
      const r = await call({ action: 'view' });
      if (request !== generation || !current()) return;
      view = r.view;
      el('assistant-error').hidden = true;
      render(force);
    } catch (e) {
      if (request === generation && current()) {
        const box = el('assistant-error');
        box.hidden = false;
        box.textContent = '读取失败：' + errorText(e);
      }
    } finally {
      if (request === generation) {
        pending = false;
        refreshAt = Date.now();
      }
    }
  }

  // 事件绑定
  el('assistant-run').onclick = () => task(async () => {
    await call({ action: 'run' });
    note('已触发拉取，稍后自动刷新。');
    setTimeout(() => refresh(true), 4000);
  });

  el('assistant-settings-toggle').onclick = () => {
    const box = el('assistant-settings');
    box.hidden = !box.hidden;
    if (!box.hidden) renderSettings();
  };

  el('assistant-search').addEventListener('input', (e) => {
    query = e.target.value || '';
    renderWorkspace(true);
  });

  el('assistant-only-attention').addEventListener('change', (e) => {
    onlyAttention = !!e.target.checked;
    renderWorkspace(true);
  });

  el('assistant-conversations').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const hasAttention = visibleGroups.some((g) => g.attention);
    const shown = visibleGroups.filter((g) => g.attention || !hasAttention || !otherCollapsed);
    if (!shown.length) return;
    e.preventDefault();
    const idx = shown.findIndex((g) => g.key === selectedKey);
    const nextIdx = e.key === 'ArrowDown'
      ? (idx < 0 ? 0 : Math.min(shown.length - 1, idx + 1))
      : (idx < 0 ? 0 : Math.max(0, idx - 1));
    selectedKey = shown[nextIdx].key;
    renderWorkspace(true);
    const row = [...el('assistant-conversations').querySelectorAll('.assistant-conv')].find((b) => b.dataset.key === selectedKey);
    row?.focus?.({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'nearest' });
  });

  window.assistantPage = {
    enter: async () => {
      signature = '';
      await refresh(true);
      if (view && !view.settings?.enabled && el('assistant-settings').hidden) {
        el('assistant-settings').hidden = false;
        renderSettings();
      }
    },
    leave: () => {
      generation++;
      pending = false;
      closeOpenMenus();
    },
    poll: async () => {
      if (Date.now() - refreshAt > 5000) await refresh();
    },
  };
})();
