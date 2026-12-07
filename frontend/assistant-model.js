/* 消息助理纯数据模型：按群/联系人聚合今日事项、合并会话分析结果、紧迫度排序与筛选。 */
'use strict';
((root) => {
  const QUESTION_PREFIX = 'personal-question:';
  const CATEGORY_NAMES = {
    need_me: '需要我处理',
    auto_reply: '已有结论',
    no_reply: '无需回复',
  };
  const REPLY_STATE_NAMES = {
    sending: '发送中',
    sent: '已发送',
    unknown: '送达待核对',
    failed: '发送失败',
  };
  const REVIEW_STATE_NAMES = {
    pending: '待确认发送',
    approved: '已确认，等待发送',
    sending: '发送中',
    sent: '已确认送达',
    unknown: '送达待核对',
    failed: '发送失败',
    manual: '已自行回复',
    ignored: '已忽略',
  };

  function decodeBase64Url(encoded) {
    if (!encoded) return '';
    try {
      const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
      const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
      if (typeof Buffer !== 'undefined') {
        return Buffer.from(padded, 'base64').toString('utf8');
      }
      const binary = atob(padded);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      return new TextDecoder('utf-8').decode(bytes);
    } catch {
      return '';
    }
  }

  function decodeReviewTarget(target) {
    const rawTarget = String(target || '').trim();
    let raw = rawTarget;
    if (rawTarget.startsWith(QUESTION_PREFIX)) {
      const rest = rawTarget.slice(QUESTION_PREFIX.length);
      const dot = rest.indexOf('.');
      if (dot > 0) {
        const decoded = decodeBase64Url(rest.slice(0, dot));
        if (decoded) raw = decoded;
      }
    }
    const groupMarker = ':group:';
    const groupIdx = raw.indexOf(groupMarker);
    if (groupIdx >= 0) {
      return {
        raw,
        kind: 'group',
        conversation: raw.slice(groupIdx + groupMarker.length).trim(),
        peer: '',
      };
    }
    if (!raw) {
      return { raw: '', kind: 'direct', conversation: '', peer: '' };
    }
    const colon = raw.lastIndexOf(':');
    return {
      raw,
      kind: 'direct',
      conversation: '',
      peer: colon >= 0 ? raw.slice(colon + 1).trim() : raw,
    };
  }

  function itemBucket(x) {
    if (!x) return 'closed';
    if (x.awaiting && x.state !== 'ignored') return 'awaiting';
    if (x.state === 'session') return 'session';
    if (x.state === 'done' || x.state === 'ignored') {
      return x.category === 'no_reply' && x.state === 'done' ? 'no_reply' : 'closed';
    }
    return x.category || 'need_me';
  }

  function isReviewAttention(r) {
    if (!r) return false;
    return !['sent', 'ignored', 'manual'].includes(r.state);
  }

  function isReviewNeedsDecision(r) {
    if (!r) return false;
    return r.state === 'pending' || r.state === 'failed' || r.state === 'unknown';
  }

  function reviewPriority(r) {
    if (!r) return 0;
    if (r.state === 'failed' || r.state === 'unknown') return 420;
    if (r.state === 'pending') return 400;
    if (r.state === 'approved' || r.state === 'sending') return 180;
    return 0;
  }

  function itemPriority(x, linkedReviews = []) {
    if (!x) return 0;
    let score = 0;
    if (x.awaiting && x.overdue && x.state !== 'ignored') score = Math.max(score, 500);
    if (x.reply_state === 'failed' || x.reply_state === 'unknown') score = Math.max(score, 420);
    for (const r of linkedReviews) {
      score = Math.max(score, reviewPriority(r));
    }
    if (!x.awaiting && x.state === 'open' && x.category === 'need_me') score = Math.max(score, 320);
    if (!x.awaiting && x.state === 'open' && x.category === 'auto_reply' && !x.reply_state) score = Math.max(score, 260);
    if (x.state === 'session' && x.queued > 0) score = Math.max(score, 220);
    if (score > 0) return score;
    if (x.awaiting && x.state !== 'ignored') return 120;
    if (x.state === 'session') return 100;
    if (x.state === 'open' && x.category === 'no_reply') return 40;
    return 10;
  }

  function isItemAttention(x, linkedReviews = []) {
    return itemPriority(x, linkedReviews) >= 200;
  }

  function reviewTimeMs(r) {
    const t = Number(r?.updated_at || 0);
    if (!t) return 0;
    return t > 1e12 ? t : t * 1000;
  }

  function itemStatusMeta(x, linkedReviews = []) {
    const activeReview = linkedReviews.find(isReviewNeedsDecision) || linkedReviews.find(isReviewAttention);
    if (x.awaiting && x.state !== 'ignored') {
      return {
        tone: x.overdue ? 'danger' : 'info',
        label: (x.overdue ? '已超时 · ' : '') + '等' + (x.awaiting_who || '对方') + '回复',
        key: 'awaiting',
      };
    }
    if (x.reply_state === 'failed') {
      return { tone: 'danger', label: '发送失败', key: 'failed' };
    }
    if (x.reply_state === 'unknown') {
      return { tone: 'warn', label: '送达待核对', key: 'unknown' };
    }
    if (activeReview) {
      return {
        tone: activeReview.state === 'failed' || activeReview.state === 'unknown' ? 'danger' : 'accent',
        label: REVIEW_STATE_NAMES[activeReview.state] || '待审核',
        key: 'review',
      };
    }
    if (x.state === 'session') {
      if (x.queued > 0) {
        return { tone: 'warn', label: `待补充 ${x.queued} 条`, key: 'queued' };
      }
      if (x.thread_status === 'archived') {
        return { tone: 'muted', label: '原会话已归档', key: 'session' };
      }
      return { tone: 'warn', label: '会话处理中', key: 'session' };
    }
    if (x.state === 'ignored') {
      return { tone: 'muted', label: '已忽略', key: 'closed' };
    }
    if (x.state === 'done') {
      if (x.category === 'no_reply') return { tone: 'muted', label: '仅知会', key: 'no_reply' };
      return { tone: 'ok', label: x.reply_state === 'sent' ? '已发送' : '已处理', key: 'closed' };
    }
    if (x.category === 'auto_reply') {
      if (x.reply_state === 'sent') return { tone: 'ok', label: '已发送', key: 'closed' };
      if (x.reply_state === 'sending') return { tone: 'info', label: '发送中', key: 'auto_reply' };
      return { tone: 'info', label: '已有结论', key: 'auto_reply' };
    }
    if (x.category === 'no_reply') {
      return { tone: 'muted', label: '无需回复', key: 'no_reply' };
    }
    return { tone: 'danger', label: '需要处理', key: 'need_me' };
  }

  function buildConversations(view) {
    const items = Array.isArray(view?.items) ? view.items : [];
    const reviews = Array.isArray(view?.reviews) ? view.reviews : [];
    const cursors = Array.isArray(view?.cursors) ? view.cursors : [];
    const batches = Array.isArray(view?.batches) ? view.batches : [];

    const batchesByItem = new Map();
    for (const b of batches) {
      if (!b?.item) continue;
      if (!batchesByItem.has(b.item)) batchesByItem.set(b.item, []);
      batchesByItem.get(b.item).push(b);
    }

    const cursorByConv = new Map();
    const cursorByPeer = new Map();
    for (const c of cursors) {
      if (c?.conversation && c.name) cursorByConv.set(c.conversation, c);
      if (c?.peer && c.name) cursorByPeer.set(c.peer, c);
    }

    const groupMap = new Map();
    const byConversation = new Map();
    const byPeer = new Map();
    const byThread = new Map();

    function ensureGroup({ key, conversation, kind, peer, name }) {
      if (groupMap.has(key)) return groupMap.get(key);
      const group = {
        key,
        conversation: conversation || '',
        kind: kind || 'direct',
        peer: peer || '',
        name: name || conversation || peer || '未命名对话',
        items: [],
        standaloneReviews: [],
        latestMs: 0,
        priority: 0,
        attention: false,
        attentionCount: 0,
        counts: {
          overdue: 0,
          review: 0,
          need_me: 0,
          auto_reply: 0,
          queued: 0,
          awaiting: 0,
          session: 0,
          closed: 0,
          no_reply: 0,
          failed: 0,
        },
        preview: '',
      };
      groupMap.set(key, group);
      if (conversation) byConversation.set(conversation, group);
      if (kind === 'direct' && peer && !byPeer.has(peer)) byPeer.set(peer, group);
      return group;
    }

    for (const rawItem of items) {
      const item = {
        ...rawItem,
        reviews: [],
        batches: batchesByItem.get(rawItem.id) || [],
      };
      const conv = item.conversation || '';
      const key = conv ? `conv:${conv}` : `item:${item.id}`;
      const cursor = cursorByConv.get(conv) || (item.peer ? cursorByPeer.get(item.peer) : null);
      const group = ensureGroup({
        key,
        conversation: conv,
        kind: item.kind || (cursor?.kind === 'group' ? 'group' : 'direct'),
        peer: item.peer || cursor?.peer || '',
        name: item.chat_name || cursor?.name || conv || item.peer || '未命名对话',
      });
      if (!group.peer && item.peer) {
        group.peer = item.peer;
        if (group.kind === 'direct' && !byPeer.has(item.peer)) byPeer.set(item.peer, group);
      }
      group.items.push(item);
      if (item.thread_id && !byThread.has(item.thread_id)) {
        byThread.set(item.thread_id, { group, item });
      }
    }

    for (const r of reviews) {
      if (!r) continue;
      if (r.thread_id && byThread.has(r.thread_id)) {
        const hit = byThread.get(r.thread_id);
        hit.item.reviews.push(r);
        continue;
      }
      const parsed = decodeReviewTarget(r.target);
      let group = null;
      if (parsed.kind === 'group' && parsed.conversation && byConversation.has(parsed.conversation)) {
        group = byConversation.get(parsed.conversation);
      } else if (r.peer && byPeer.has(r.peer)) {
        group = byPeer.get(r.peer);
      } else if (parsed.peer && byPeer.has(parsed.peer)) {
        group = byPeer.get(parsed.peer);
      }
      if (!group) {
        const conv = parsed.conversation || '';
        const peer = r.peer || parsed.peer || '';
        const cursor = (conv && cursorByConv.get(conv)) || (peer && cursorByPeer.get(peer)) || null;
        const kind = parsed.kind === 'group' ? 'group' : (cursor?.kind === 'group' ? 'group' : 'direct');
        const key = conv
          ? `conv:${conv}`
          : peer
            ? `peer:${peer}`
            : `review:${r.thread_id || r.event_id}`;
        const name = cursor?.name || r.peer_name || peer || conv || '待审核会话';
        group = ensureGroup({ key, conversation: conv, kind, peer, name });
      }
      group.standaloneReviews.push(r);
    }

    const groups = [...groupMap.values()];
    for (const g of groups) {
      g.items.sort((a, b) => {
        const pa = itemPriority(a, a.reviews);
        const pb = itemPriority(b, b.reviews);
        if (pa !== pb) return pb - pa;
        return (b.updated_ms || 0) - (a.updated_ms || 0);
      });
      g.standaloneReviews.sort((a, b) => {
        const pa = reviewPriority(a);
        const pb = reviewPriority(b);
        if (pa !== pb) return pb - pa;
        return reviewTimeMs(b) - reviewTimeMs(a);
      });

      let topPreview = '';
      let topPreviewScore = -1;
      for (const item of g.items) {
        const score = itemPriority(item, item.reviews);
        const att = isItemAttention(item, item.reviews);
        item._priority = score;
        item._attention = att;
        item._bucket = itemBucket(item);
        if (att) g.attentionCount++;
        if (item.awaiting && item.state !== 'ignored') {
          g.counts.awaiting++;
          if (item.overdue) g.counts.overdue++;
        }
        if (item.reply_state === 'failed' || item.reply_state === 'unknown') g.counts.failed++;
        if (item.reviews.some(isReviewNeedsDecision)) g.counts.review++;
        if (!item.awaiting && item.state === 'open' && item.category === 'need_me') g.counts.need_me++;
        if (!item.awaiting && item.state === 'open' && item.category === 'auto_reply' && !item.reply_state) g.counts.auto_reply++;
        if (item.state === 'session') {
          g.counts.session++;
          if (item.queued > 0) g.counts.queued++;
        }
        if (item._bucket === 'no_reply') g.counts.no_reply++;
        if (item._bucket === 'closed' || item.reply_state === 'sent') g.counts.closed++;

        let itemLatest = item.updated_ms || item.created_ms || 0;
        for (const r of item.reviews) {
          itemLatest = Math.max(itemLatest, reviewTimeMs(r));
        }
        g.latestMs = Math.max(g.latestMs, itemLatest);
        g.priority = Math.max(g.priority, score);
        if (score > topPreviewScore) {
          topPreviewScore = score;
          topPreview = item.title || item.summary || '';
        }
      }
      for (const r of g.standaloneReviews) {
        const score = reviewPriority(r);
        if (isReviewAttention(r)) {
          g.attentionCount++;
          g.counts.review++;
        }
        g.counts.session++;
        g.latestMs = Math.max(g.latestMs, reviewTimeMs(r));
        g.priority = Math.max(g.priority, score);
        if (score > topPreviewScore) {
          topPreviewScore = score;
          topPreview = (r.draft || r.input || '会话分析结果').replace(/\s+/g, ' ').trim();
        }
      }
      g.attention = g.attentionCount > 0;
      g.preview = topPreview || '今日动态';
    }

    groups.sort((a, b) => {
      if (a.attention !== b.attention) return a.attention ? -1 : 1;
      if (a.attention && a.priority !== b.priority) return b.priority - a.priority;
      if (a.latestMs !== b.latestMs) return b.latestMs - a.latestMs;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

    return groups;
  }

  function matchesFilter(group, filter) {
    if (!filter || filter === 'all') return true;
    if (filter === 'attention') return group.attention;
    if (filter === 'awaiting') return group.counts.awaiting > 0;
    if (filter === 'session') return group.counts.session > 0;
    if (filter === 'closed') return group.counts.closed > 0 || group.counts.no_reply > 0;
    return true;
  }

  function matchesQuery(group, rawQuery) {
    const q = String(rawQuery || '').trim().toLowerCase();
    if (!q) return true;
    if ((group.name || '').toLowerCase().includes(q)) return true;
    if ((group.conversation || '').toLowerCase().includes(q)) return true;
    for (const item of group.items) {
      if ((item.title || '').toLowerCase().includes(q)) return true;
      if ((item.summary || '').toLowerCase().includes(q)) return true;
      if ((item.reply || '').toLowerCase().includes(q)) return true;
      for (const m of item.messages || []) {
        if ((m.sender_name || '').toLowerCase().includes(q)) return true;
        if ((m.text || '').toLowerCase().includes(q)) return true;
      }
      for (const r of item.reviews || []) {
        if ((r.draft || '').toLowerCase().includes(q) || (r.input || '').toLowerCase().includes(q)) return true;
      }
    }
    for (const r of group.standaloneReviews) {
      if ((r.peer_name || '').toLowerCase().includes(q)) return true;
      if ((r.draft || '').toLowerCase().includes(q) || (r.input || '').toLowerCase().includes(q)) return true;
    }
    return false;
  }

  function filterConversations(groups, { filter = 'all', query = '', onlyAttention = false } = {}) {
    return (groups || []).filter((g) => {
      if (onlyAttention && !g.attention) return false;
      if (!matchesFilter(g, filter)) return false;
      return matchesQuery(g, query);
    });
  }

  function partitionConversationEntries(group, filter = 'all') {
    const primaryItems = [];
    const quietItems = [];
    const reviews = [];

    for (const r of group?.standaloneReviews || []) {
      if (filter === 'awaiting') continue;
      if (filter === 'closed' && isReviewAttention(r)) continue;
      if (filter === 'attention' && !isReviewAttention(r)) continue;
      reviews.push(r);
    }

    for (const item of group?.items || []) {
      const b = item._bucket || itemBucket(item);
      const isQuiet = !item._attention && (b === 'no_reply' || b === 'closed' || item.reply_state === 'sent');
      if (filter === 'attention' && !item._attention) continue;
      if (filter === 'awaiting' && b !== 'awaiting') continue;
      if (filter === 'session' && item.state !== 'session' && !(item.reviews && item.reviews.length)) continue;
      if (filter === 'closed') {
        if (b === 'closed' || b === 'no_reply' || item.reply_state === 'sent') quietItems.push(item);
        continue;
      }
      if (isQuiet) quietItems.push(item);
      else primaryItems.push(item);
    }

    return { standaloneReviews: reviews, primaryItems, quietItems };
  }

  function conversationBadges(group) {
    const out = [];
    const c = group?.counts || {};
    if (c.overdue > 0) out.push({ tone: 'danger', text: c.overdue > 1 ? `${c.overdue} 超时` : '已超时' });
    if (c.failed > 0) out.push({ tone: 'danger', text: '发送异常' });
    if (c.review > 0) out.push({ tone: 'accent', text: c.review > 1 ? `${c.review} 待审` : '待审核' });
    if (c.need_me > 0) out.push({ tone: 'danger', text: `${c.need_me} 待办` });
    if (c.auto_reply > 0) out.push({ tone: 'info', text: `${c.auto_reply} 结论` });
    if (c.queued > 0) out.push({ tone: 'warn', text: '待补充' });
    if (out.length === 0) {
      if (c.awaiting > 0) out.push({ tone: 'info', text: '等回复' });
      else if (c.session > 0) out.push({ tone: 'warn', text: '处理中' });
      else if (c.no_reply > 0 && c.closed === 0) out.push({ tone: 'muted', text: '仅知会' });
      else out.push({ tone: 'ok', text: '已清完' });
    }
    return out.slice(0, 2);
  }

  function summarizeCounts(groups) {
    const list = groups || [];
    return {
      all: list.length,
      attention: list.filter((g) => g.attention).length,
      awaiting: list.filter((g) => g.counts.awaiting > 0).length,
      session: list.filter((g) => g.counts.session > 0).length,
      closed: list.filter((g) => g.counts.closed > 0 || g.counts.no_reply > 0).length,
    };
  }

  const exported = {
    CATEGORY_NAMES,
    REPLY_STATE_NAMES,
    REVIEW_STATE_NAMES,
    decodeReviewTarget,
    itemBucket,
    isReviewAttention,
    isReviewNeedsDecision,
    itemPriority,
    isItemAttention,
    itemStatusMeta,
    buildConversations,
    filterConversations,
    partitionConversationEntries,
    conversationBadges,
    summarizeCounts,
  };

  root.AssistantModel = exported;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
