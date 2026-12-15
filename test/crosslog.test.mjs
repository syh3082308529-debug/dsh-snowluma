import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CrossChatLog,
  renderPrivateContext,
  renderGroupContext,
} from '../dist/bridge/crosslog.js';

const entry = (overrides = {}) => ({
  scope: 'private',
  peerId: '43',
  senderId: '43',
  senderName: '小明',
  text: '随便聊聊',
  time: Date.now(),
  ...overrides,
});

test('按会话筛选私聊记录', () => {
  const log = new CrossChatLog(50, 60000);
  log.record(entry({ text: '给 43 说的话' }));
  log.record(entry({ peerId: '44', senderId: '44', senderName: '小红', text: '给 44 说的话' }));
  log.record(entry({ scope: 'group', peerId: '100000003', senderId: '43', text: '群里的话' }));

  const mine = log.privateFor('43');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].text, '给 43 说的话');
});

test('群聊记录优先带出本人发言', () => {
  const log = new CrossChatLog(50, 60000);
  const now = Date.now();
  log.record(entry({ scope: 'group', peerId: '1', senderId: '99', senderName: '别人', text: '别人的话', time: now - 1000 }));
  log.record(entry({ scope: 'group', peerId: '1', senderId: '43', text: '我的话', time: now - 500 }));
  const list = log.groupsFor('43', now, 8);
  assert.deepEqual(list.map((e) => e.text), ['别人的话', '我的话']);
  assert.ok(list.some((e) => e.senderId === '43'));
});

test('过期记录不再出现', () => {
  const log = new CrossChatLog(50, 1000);
  const now = Date.now();
  log.record(entry({ time: now - 5000 }));
  assert.equal(log.fresh(now).length, 0);
  assert.equal(log.privateFor('43', now).length, 0);
});

test('容量上限', () => {
  const log = new CrossChatLog(3, 60000);
  for (let i = 0; i < 5; i += 1) log.record(entry({ text: `m${i}` }));
  assert.deepEqual(log.fresh().map((e) => e.text), ['m2', 'm3', 'm4']);
});

test('空文本不记录', () => {
  const log = new CrossChatLog(10, 60000);
  log.record(entry({ text: '   ' }));
  assert.equal(log.fresh().length, 0);
});

test('渲染私聊上下文带隐私提示', () => {
  const text = renderPrivateContext([entry({ text: '我想换工作' })], 8);
  assert.match(text, /他私下里说过/);
  assert.match(text, /小明：我想换工作/);
  assert.match(text, /群里不要复述/);
});

test('渲染群聊上下文带场景标签', () => {
  const text = renderGroupContext([
    entry({ scope: 'group', peerId: '100000003', senderId: '43', text: '晚上开黑吗' }),
  ]);
  assert.match(text, /群里最近 \d+ 条/);
  assert.match(text, /\[群100000003\] 小明：晚上开黑吗/);
});

test('渲染时截断超长单行', () => {
  const text = renderPrivateContext([entry({ text: 'x'.repeat(500) })], 8);
  assert.ok(text.length < 400);
});
