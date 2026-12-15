import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, inject, name, Config } from '../dist/index.js';

test('插件元数据', () => {
  assert.equal(name, 'dsh-snowluma');
  assert.deepEqual(inject, ['agents', 'tools']);
  assert.equal(typeof apply, 'function');
});

test('配置默认值可校验', () => {
  const config = Config();
  assert.equal(config.mode, 'forward');
  assert.equal(config.url, 'ws://127.0.0.1:3001');
  assert.equal(config.requireMention, true);
  assert.equal(config.textChunkLimit, 1500);
  assert.equal(config.access.c2cMode, 'open');
  assert.deepEqual(config.access.groupAllow, []);
  assert.equal(config.commandsEnabled, true);
});

test('配置可覆盖', () => {
  const config = Config({ mode: 'reverse', port: 7000, requireMention: false });
  assert.equal(config.mode, 'reverse');
  assert.equal(config.port, 7000);
  assert.equal(config.requireMention, false);
});

