import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutgoingRecords } from '../dist/bridge/records.js';

test('出站记录写进 <名字>.md，格式「我：」', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rec-'));
  const records = new OutgoingRecords(dir, async (t) => (t.scope === 'group' ? `群-测试-${t.peerId}` : `小明-${t.peerId}`));
  await records.append({ scope: 'private', peerId: '123' }, '在吗', true);
  await records.append({ scope: 'group', peerId: '456' }, '大家好', true);
  const files = await readdir(dir);
  assert.deepEqual(files.sort(), ['小明-123.md', '群-测试-456.md'].sort());
  const text = await readFile(join(dir, '小明-123.md'), 'utf8');
  assert.match(text, /我：在吗/);
});

test('发送失败也要记，标明失败', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rec2-'));
  const records = new OutgoingRecords(dir, async (t) => `X-${t.peerId}`);
  await records.append({ scope: 'private', peerId: '9' }, '发不出去的话', false);
  const text = await readFile(join(dir, 'X-9.md'), 'utf8');
  assert.match(text, /我（发送失败）：发不出去的话/);
});

test('空文本不记录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rec3-'));
  const records = new OutgoingRecords(dir, async (t) => `X-${t.peerId}`);
  await records.append({ scope: 'private', peerId: '9' }, '   ', true);
  const files = await readdir(dir).catch(() => []);
  assert.equal(files.length, 0);
});
