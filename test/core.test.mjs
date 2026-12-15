import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAccess } from '../dist/bridge/gate.js';
import { GroupHistory, renderHistory } from '../dist/bridge/history.js';
import { Deduper } from '../dist/bridge/dedupe.js';
import { KeyQueue } from '../dist/bridge/queue.js';

test('访问控制：disabled / allowlist / open', () => {
  const disabled = { access: { c2cMode: 'disabled', c2cAllow: [], groupMode: 'disabled', groupAllow: [] } };
  assert.equal(checkAccess(disabled, 'private', '1').allowed, false);

  const allow = { access: { c2cMode: 'allowlist', c2cAllow: ['42'], groupMode: 'allowlist', groupAllow: ['8888'] } };
  assert.equal(checkAccess(allow, 'private', '42').allowed, true);
  assert.equal(checkAccess(allow, 'private', '43').allowed, false);
  assert.equal(checkAccess(allow, 'group', '8888').allowed, true);
  assert.equal(checkAccess(allow, 'group', '9999').allowed, false);

  const open = { access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] } };
  assert.equal(checkAccess(open, 'group', 'anything').allowed, true);
});

test('群历史：上限、取出即清空、格式化', () => {
  const history = new GroupHistory(2);
  history.push('k', { senderId: '1', senderName: 'A', text: 'a', time: 1 });
  history.push('k', { senderId: '2', senderName: 'B', text: 'b', time: 2 });
  history.push('k', { senderId: '3', senderName: 'C', text: 'c', time: 3 });
  assert.equal(history.size('k'), 2);
  const entries = history.take('k');
  assert.deepEqual(entries.map((e) => e.text), ['b', 'c']);
  assert.equal(history.size('k'), 0);

  const rendered = renderHistory(entries);
  assert.match(rendered, /群聊上下文开始/);
  assert.match(rendered, /\[B \(2\)\] b/);
});

test('去重：TTL 内重复命中', () => {
  const dedupe = new Deduper(1000);
  assert.equal(dedupe.check('m1', 100), false);
  assert.equal(dedupe.check('m1', 200), true);
  assert.equal(dedupe.check('m1', 1200), false);
});

test('队列：串行执行且超限丢弃', async () => {
  const queue = new KeyQueue(2);
  const order = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  queue.enqueue('k', async () => {
    order.push('start-1');
    await gate;
    order.push('end-1');
  });
  assert.equal(queue.enqueue('k', async () => order.push('task-2')), 'accepted');
  assert.equal(queue.enqueue('k', async () => order.push('task-3')), 'overflow');
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(order, ['start-1', 'end-1', 'task-2']);
  assert.equal(queue.pending('k'), 0);
});
