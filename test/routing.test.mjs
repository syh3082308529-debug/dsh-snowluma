// 来源标签 + 出站目标路由测试
import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceLabel, parseReplyTarget, TargetRegistry, targetId, LabelTracker } from '../dist/bridge/routing.js';
import { createOutboundHandler } from '../dist/bridge/outbound.js';

const sleep = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const config = { textChunkLimit: 200 };

function makeHandler(record, depsExtra = {}) {
  const sent = [];
  const errors = [];
  const bridge = { findBySessionId: (id) => (id === record.sessionId ? record : undefined) };
  const handler = createOutboundHandler({
    config,
    logger,
    bridge,
    send: async (scope, peerId, text) => { sent.push({ scope, peerId, text }); },
    resolveTarget: (label) => depsExtra.resolve?.(label),
    onSendError: (rec, message) => { errors.push({ rec, message }); },
  });
  return { handler, sent, errors, record };
}

const assistantEvent = (text) => ({
  type: 'assistant/message',
  data: { message: { content: [{ type: 'text', text }] } },
});

test('来源标签：私聊 c2c / 群聊 group', () => {
  assert.equal(sourceLabel({ scope: 'private', peerId: '123', senderName: '示例用户' }), '[c2c:123 | 示例用户]');
  assert.equal(
    sourceLabel({ scope: 'group', peerId: '745', senderName: '好友甲', groupName: '示例群' }),
    '[group:745 | 示例群 | 好友甲]',
  );
});

test('目标标记解析与错误', () => {
  const r = parseReplyTarget('给你说个事 [target:c2c:999]');
  assert.equal(r.text.trim(), '给你说个事');
  assert.equal(r.target, 'c2c:999');
  const bad = parseReplyTarget('x [target:]');
  assert.match(bad.error ?? '', /空/);
});

test('registry：已登记才解析，未登记不猜', () => {
  const reg = new TargetRegistry();
  reg.register({ scope: 'private', peerId: '123', label: 'c2c:123' });
  assert.equal(reg.resolve('c2c:123')?.peerId, '123');
  assert.equal(reg.resolve('c2c:456'), undefined);
  assert.equal(targetId('group', '745'), 'group:745');
});

test('私聊回复落私聊，群聊回复落群', async () => {
  const privateRecord = { sessionId: 's1', sessionKey: 'k1', scope: 'private', peerId: '123', senderId: '123' };
  const groupRecord = { sessionId: 's2', sessionKey: 'k2', scope: 'group', peerId: '745', senderId: '100000006' };
  const a = makeHandler(privateRecord);
  a.handler({ id: 's1' }, assistantEvent('私聊里回你'));
  await sleep();
  assert.deepEqual(a.sent.map((x) => `${x.scope}:${x.peerId}`), ['private:123']);

  const b = makeHandler(groupRecord);
  b.handler({ id: 's2' }, assistantEvent('群里回你们'));
  await sleep();
  assert.deepEqual(b.sent.map((x) => `${x.scope}:${x.peerId}`), ['group:745']);
});

test('同一轮先群后私，落点不互换', async () => {
  const groupRecord = { sessionId: 'g', sessionKey: 'kg', scope: 'group', peerId: '745', senderId: '1' };
  const privateRecord = { sessionId: 'p', sessionKey: 'kp', scope: 'private', peerId: '123', senderId: '123' };
  const g = makeHandler(groupRecord);
  const p = makeHandler(privateRecord);
  g.handler({ id: 'g' }, assistantEvent('群里那句'));
  p.handler({ id: 'p' }, assistantEvent('私聊那句'));
  await sleep();
  assert.deepEqual(g.sent.map((x) => `${x.scope}:${x.peerId}`), ['group:745']);
  assert.deepEqual(p.sent.map((x) => `${x.scope}:${x.peerId}`), ['private:123']);
});

test('跨会话：显式 target 生效', async () => {
  const record = { sessionId: 'p', sessionKey: 'kp', scope: 'private', peerId: '123', senderId: '123' };
  const target = { scope: 'group', peerId: '745', label: 'group:745' };
  const h = makeHandler(record, { resolve: (label) => (label === 'group:745' ? target : undefined) });
  h.handler({ id: 'p' }, assistantEvent('去群里说一声 [target:group:745]'));
  await sleep();
  assert.deepEqual(h.sent.map((x) => `${x.scope}:${x.peerId}`), ['group:745']);
  assert.equal(h.sent[0].text.includes('[target'), false);
});

test('不存在的会话 id：直接报错，不发到上一个会话', async () => {
  const record = { sessionId: 'p', sessionKey: 'kp', scope: 'private', peerId: '123', senderId: '123' };
  const h = makeHandler(record, { resolve: () => undefined });
  h.handler({ id: 'p' }, assistantEvent('发到一个不存在的群 [target:group:999]'));
  await sleep();
  assert.equal(h.sent.length, 0, '不该静默发到当前会话');
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0].message, /目标会话不存在/);
});

test('同一会话连续消息只写一次标签，换人重写', () => {
  const tracker = new LabelTracker();
  const a = sourceLabel({ scope: 'group', peerId: '745', senderName: '好友甲', groupName: '示例群' });
  const b = sourceLabel({ scope: 'group', peerId: '745', senderName: '好友乙', groupName: '示例群' });
  assert.equal(tracker.line('k', a), a + '\n');
  assert.equal(tracker.line('k', a), '', '同一会话同一人第二次不重写');
  assert.equal(tracker.line('k', b), b + '\n', '换人要重写');
  assert.equal(tracker.line('other', a), a + '\n', '换会话要重写');
});
