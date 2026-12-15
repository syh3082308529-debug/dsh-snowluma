import test from 'node:test';
import assert from 'node:assert/strict';
import { ProactiveTurns, isSilence } from '../dist/bridge/proactive-turns.js';

test('沉默判定', () => {
  assert.equal(isSilence('沉默'), true);
  assert.equal(isSilence('沉默。'), true);
  assert.equal(isSilence(' 沉默 '), true);
  assert.equal(isSilence(''), true);
  assert.equal(isSilence('在吗'), false);
});

test('主动轮次标记只消费一次', () => {
  const turns = new ProactiveTurns();
  turns.mark('k1', { scope: 'private', peerId: '1', note: 'n', startedAt: 1 });
  assert.equal(turns.take('k1')?.peerId, '1');
  assert.equal(turns.take('k1'), undefined);
});

test('clear 能清掉未消费的标记', () => {
  const turns = new ProactiveTurns();
  turns.mark('k2', { scope: 'group', peerId: '2', note: 'n', startedAt: 1 });
  assert.ok(turns.peek('k2'));
  turns.clear('k2');
  assert.equal(turns.peek('k2'), undefined);
});
