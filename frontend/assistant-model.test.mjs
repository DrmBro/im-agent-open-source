import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const model = require('./assistant-model.js');

function b64url(text) {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

test('decodeReviewTarget extracts group conversation from plain and personal-question addresses', () => {
  assert.deepEqual(model.decodeReviewTarget('dingtalk_personal:acc1:group:cid_123'), {
    raw: 'dingtalk_personal:acc1:group:cid_123',
    kind: 'group',
    conversation: 'cid_123',
    peer: '',
  });

  const encoded = `personal-question:${b64url('acc1:group:cid_alpha')}.hash999`;
  assert.deepEqual(model.decodeReviewTarget(encoded), {
    raw: 'acc1:group:cid_alpha',
    kind: 'group',
    conversation: 'cid_alpha',
    peer: '',
  });

  const directEncoded = `personal-question:${b64url('acc1:user_77')}.hash111`;
  assert.deepEqual(model.decodeReviewTarget(directEncoded), {
    raw: 'acc1:user_77',
    kind: 'direct',
    conversation: '',
    peer: 'user_77',
  });
});

test('buildConversations groups items by conversation and merges reviews by thread_id, group target, peer, or synthetic group', () => {
  const view = {
    items: [
      {
        id: 'item-1',
        conversation: 'conv-prod',
        kind: 'group',
        chat_name: '产品研发群',
        title: '接口超时排查',
        category: 'need_me',
        state: 'session',
        thread_id: 'thread-abc',
        summary: '下游超时配置异常',
        updated_ms: 2000,
        messages: [{ message_id: 'm1', sender_name: '李四', text: '接口挂了', created_ms: 1900 }],
      },
      {
        id: 'item-2',
        conversation: 'conv-prod',
        kind: 'group',
        chat_name: '产品研发群',
        title: '发版通知',
        category: 'no_reply',
        state: 'done',
        summary: '今晚八点发布',
        updated_ms: 1000,
        messages: [],
      },
      {
        id: 'item-3',
        conversation: 'conv-zs',
        kind: 'direct',
        peer: 'uid-zs',
        chat_name: '张三',
        title: '下午评审时间',
        category: 'need_me',
        state: 'open',
        summary: '确认两点还是三点',
        updated_ms: 3000,
        messages: [],
      },
    ],
    reviews: [
      {
        event_id: 'rev-linked',
        thread_id: 'thread-abc',
        peer: 'uid-ls',
        peer_name: '李四',
        target: 'acc:group:conv-prod',
        draft: '已定位到网关超时，建议调整到 10s',
        state: 'pending',
        can_send: true,
        updated_at: 2500,
      },
      {
        event_id: 'rev-group-standalone',
        thread_id: 'thread-old',
        peer: 'uid-ww',
        peer_name: '王五',
        target: `personal-question:${b64url('acc:group:conv-prod')}.q1`,
        draft: '补充说明：已同步 QA',
        state: 'pending',
        can_send: true,
        updated_at: 2600,
      },
      {
        event_id: 'rev-orphan-direct',
        thread_id: 'thread-solo',
        peer: 'uid-solo',
        peer_name: '赵六',
        target: 'acc:uid-solo',
        draft: '好的，我稍后发你文档',
        state: 'pending',
        can_send: true,
        updated_at: 4000,
      },
    ],
    cursors: [
      { conversation: 'conv-prod', kind: 'group', name: '产品研发群' },
    ],
    batches: [
      { item: 'item-1', state: 'sent', message_ids: ['m1'] },
    ],
  };

  const groups = model.buildConversations(view);
  assert.equal(groups.length, 3);

  const prod = groups.find(g => g.conversation === 'conv-prod');
  assert.ok(prod);
  assert.equal(prod.items.length, 2);
  const linkedItem = prod.items.find(i => i.id === 'item-1');
  assert.equal(linkedItem.reviews.length, 1);
  assert.equal(linkedItem.reviews[0].event_id, 'rev-linked');
  assert.equal(linkedItem.batches.length, 1);
  assert.equal(prod.standaloneReviews.length, 1);
  assert.equal(prod.standaloneReviews[0].event_id, 'rev-group-standalone');

  const orphan = groups.find(g => g.name === '赵六');
  assert.ok(orphan);
  assert.equal(orphan.kind, 'direct');
  assert.equal(orphan.attention, true);
  assert.equal(orphan.standaloneReviews.length, 1);
  assert.equal(orphan.latestMs, 4000 * 1000);
});

test('buildConversations prioritizes attention conversations: overdue > review/failed > need_me > auto_reply > queued > other', () => {
  const view = {
    items: [
      { id: 'quiet', conversation: 'c-quiet', kind: 'group', chat_name: '日常群', title: '通知', category: 'no_reply', state: 'done', updated_ms: 9000 },
      { id: 'queued', conversation: 'c-queued', kind: 'group', chat_name: '派发群', title: '补充', category: 'need_me', state: 'session', queued: 2, updated_ms: 8000 },
      { id: 'auto', conversation: 'c-auto', kind: 'group', chat_name: '结论群', title: '已有答案', category: 'auto_reply', state: 'open', reply: '可以', updated_ms: 7000 },
      { id: 'need', conversation: 'c-need', kind: 'direct', chat_name: '待办人', title: '需拍板', category: 'need_me', state: 'open', updated_ms: 6000 },
      { id: 'failed', conversation: 'c-failed', kind: 'direct', chat_name: '失败人', title: '发送失败', category: 'auto_reply', state: 'open', reply_state: 'failed', updated_ms: 5000 },
      { id: 'overdue', conversation: 'c-overdue', kind: 'group', chat_name: '超时群', title: '等回复', category: 'need_me', state: 'open', awaiting: true, overdue: true, updated_ms: 4000 },
    ],
    reviews: [],
    cursors: [],
    batches: [],
  };

  const groups = model.buildConversations(view);
  assert.deepEqual(
    groups.map(g => g.conversation),
    ['c-overdue', 'c-failed', 'c-need', 'c-auto', 'c-queued', 'c-quiet'],
  );
  assert.equal(groups.filter(g => g.attention).length, 5);
  assert.equal(groups.filter(g => !g.attention).length, 1);
});

test('filterConversations supports filter tabs, onlyAttention toggle, and keyword search across names and message content', () => {
  const view = {
    items: [
      {
        id: 'i1',
        conversation: 'c1',
        kind: 'group',
        chat_name: '数据排查群',
        title: 'StarRocks 慢查询',
        summary: '检查物化视图刷新',
        category: 'need_me',
        state: 'open',
        updated_ms: 3000,
        messages: [{ sender_name: '小明', text: '订单表延迟 20 分钟' }],
      },
      {
        id: 'i2',
        conversation: 'c2',
        kind: 'direct',
        chat_name: '王强',
        title: '等对方确认方案',
        summary: '已发文档',
        category: 'need_me',
        state: 'open',
        awaiting: true,
        overdue: false,
        updated_ms: 2000,
        messages: [],
      },
      {
        id: 'i3',
        conversation: 'c3',
        kind: 'group',
        chat_name: '行政通知群',
        title: '周五团建',
        summary: '知会即可',
        category: 'no_reply',
        state: 'done',
        updated_ms: 1000,
        messages: [],
      },
    ],
    reviews: [],
    cursors: [],
    batches: [],
  };

  const groups = model.buildConversations(view);
  assert.equal(model.filterConversations(groups, { filter: 'all', onlyAttention: true }).length, 1);
  assert.equal(model.filterConversations(groups, { filter: 'awaiting' }).map(g => g.conversation).join(','), 'c2');
  assert.equal(model.filterConversations(groups, { filter: 'closed' }).map(g => g.conversation).join(','), 'c3');
  assert.equal(model.filterConversations(groups, { filter: 'all', query: '物化视图' }).map(g => g.conversation).join(','), 'c1');
  assert.equal(model.filterConversations(groups, { filter: 'all', query: '延迟 20 分钟' }).map(g => g.conversation).join(','), 'c1');
});

test('partitionConversationEntries separates primary active entries from quiet no_reply/closed items', () => {
  const view = {
    items: [
      { id: 'a', conversation: 'c1', kind: 'group', chat_name: '研发群', title: '需确认', category: 'need_me', state: 'open', updated_ms: 3000 },
      { id: 'b', conversation: 'c1', kind: 'group', chat_name: '研发群', title: '知会', category: 'no_reply', state: 'done', updated_ms: 2000 },
      { id: 'c', conversation: 'c1', kind: 'group', chat_name: '研发群', title: '已忽略', category: 'need_me', state: 'ignored', updated_ms: 1000 },
    ],
    reviews: [],
    cursors: [],
    batches: [],
  };

  const [group] = model.buildConversations(view);
  const split = model.partitionConversationEntries(group, 'all');
  assert.deepEqual(split.primaryItems.map(x => x.id), ['a']);
  assert.deepEqual(split.quietItems.map(x => x.id), ['b', 'c']);

  const closedSplit = model.partitionConversationEntries(group, 'closed');
  assert.deepEqual(closedSplit.primaryItems.map(x => x.id), []);
  assert.deepEqual(closedSplit.quietItems.map(x => x.id), ['b', 'c']);
});

test('conversationBadges and summarizeCounts reflect top signals with at most two badges', () => {
  const view = {
    items: [
      { id: '1', conversation: 'c1', kind: 'group', chat_name: '故障群', title: '超时', category: 'need_me', state: 'open', awaiting: true, overdue: true, updated_ms: 5000 },
      { id: '2', conversation: 'c1', kind: 'group', chat_name: '故障群', title: '待办', category: 'need_me', state: 'open', updated_ms: 4000 },
      { id: '3', conversation: 'c2', kind: 'direct', chat_name: '小王', title: '已发', category: 'auto_reply', state: 'open', reply_state: 'sent', updated_ms: 3000 },
    ],
    reviews: [],
    cursors: [],
    batches: [],
  };

  const groups = model.buildConversations(view);
  assert.deepEqual(model.summarizeCounts(groups), {
    all: 2,
    attention: 1,
    awaiting: 1,
    session: 0,
    closed: 1,
  });
  assert.deepEqual(model.conversationBadges(groups[0]), [
    { tone: 'danger', text: '已超时' },
    { tone: 'danger', text: '1 待办' },
  ]);
  assert.deepEqual(model.conversationBadges(groups[1]), [
    { tone: 'ok', text: '已清完' },
  ]);
});
