import test from 'node:test';
import assert from 'node:assert/strict';
import { ChimeInGate } from '../dist/bridge/proactive.js';

const gate = (overrides = {}) =>
  new ChimeInGate({ chance: 0, cooldownMs: 0, minChars: 2, keywords: [], ...overrides });

test('太短的消息不接', () => {
  const g = gate({ chance: 1 });
  assert.equal(g.allow('k', '嗯', 0, 1000, () => 0), false);
  assert.equal(g.allow('k', '哈哈', 0, 1000, () => 0), true);
});

test('只发图片也算有效内容', () => {
  const g = gate({ chance: 1, minChars: 10 });
  assert.equal(g.allow('k', '', 1, 1000, () => 0), true);
});

test('chance=0 时不接（除非关键词）', () => {
  const g = gate({ chance: 0 });
  assert.equal(g.allow('k', '今天好热啊', 0, 1000, () => 0), false);
});

test('概率抽中才接', () => {
  const g = gate({ chance: 0.5 });
  assert.equal(g.allow('k1', '今天好热啊', 0, 1000, () => 0.1), true);
  assert.equal(g.allow('k2', '今天好热啊', 0, 1000, () => 0.9), false);
});

test('关键词命中无视概率和冷却', () => {
  const g = gate({ chance: 0, cooldownMs: 60000, keywords: ['肥鱼'] });
  assert.equal(g.allow('k', '肥鱼在吗', 0, 1000, () => 0.99), true);
  assert.equal(g.allow('k', '肥鱼又来了', 0, 2000, () => 0.99), true);
});

test('冷却期内不再接', () => {
  const g = gate({ chance: 1, cooldownMs: 60000 });
  assert.equal(g.allow('k', '第一句', 0, 1000, () => 0), true);
  assert.equal(g.allow('k', '第二句', 0, 2000, () => 0), false);
  assert.equal(g.allow('k', '第三句', 0, 1000 + 60000, () => 0), true);
});

test('冷却按会话隔离', () => {
  const g = gate({ chance: 1, cooldownMs: 60000 });
  assert.equal(g.allow('a', '第一句', 0, 1000, () => 0), true);
  assert.equal(g.allow('b', '第一句', 0, 1000, () => 0), true);
});

test('clear 后冷却重置', () => {
  const g = gate({ chance: 1, cooldownMs: 60000 });
  assert.equal(g.allow('k', '第一句', 0, 1000, () => 0), true);
  g.clear('k');
  assert.equal(g.allow('k', '第二句', 0, 2000, () => 0), true);
});
