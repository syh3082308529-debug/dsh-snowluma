import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMemoryMarkers, dateKey, tail, recentDiaryPaths } from '../dist/bridge/memory.js';

test('解析记忆标记：四种都认', () => {
  const { text, writes } = parseMemoryMarkers('好呀[记:好友甲喜欢斗图][人物:头像总是灰][承诺:少发图][日记:今天斗图]');
  assert.equal(text, '好呀');
  assert.deepEqual(
    writes.map((w) => w.kind),
    ['fact', 'person', 'promise', 'diary'],
  );
  assert.equal(writes[0].text, '好友甲喜欢斗图');
});

test('空标记被丢掉，原文其余标记保留', () => {
  const { text, writes } = parseMemoryMarkers('[记: ][sticker:笑死]');
  assert.equal(writes.length, 0);
  assert.equal(text, '[sticker:笑死]');
});

test('日期键补零', () => {
  assert.equal(dateKey(new Date(2026, 0, 5, 10, 0, 0)), '2026-01-05');
});

test('tail 按行截断', () => {
  const text = 'aaa\nbbb\nccc\nddd';
  const out = tail(text, 9);
  assert.ok(out.length <= 9);
  assert.ok(text.endsWith(out));
});

test('recentDiaryPaths 返回最近几天', () => {
  const paths = recentDiaryPaths('C:/x', 2, new Date(2026, 9, 29, 10, 0, 0));
  assert.equal(paths.length, 2);
  assert.ok(paths[1].endsWith('2026-10-29.md'));
  assert.ok(paths[0].endsWith('2026-10-28.md'));
});
