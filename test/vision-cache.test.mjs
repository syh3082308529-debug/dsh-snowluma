import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VisionCache } from '../dist/bridge/vision-cache.js';

test('识图缓存：落盘、写元信息、识别后删除只留索引', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vc-'));
  const cache = new VisionCache(dir);
  const saved = await cache.save(new Uint8Array([1, 2, 3, 4]), 'image/png', {
    kind: 'message',
    scope: 'group',
    peerId: '100000003',
    senderId: '100000001',
    source: 'http://example.com/a.png',
  });
  assert.ok(saved?.path.endsWith('.png'));
  assert.ok(readdir(dir).then((f) => f.some((x) => x.endsWith('.png'))));

  await cache.sweep([saved.path]);
  const after = await readdir(dir);
  assert.ok(!after.some((x) => x.endsWith('.png')));
  const index = await readFile(join(dir, 'index.jsonl'), 'utf8');
  assert.match(index, /"kind":"message"/);
  assert.match(index, /100000003/);
});

test('识图缓存：非图片类型用 bin 后缀', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vc2-'));
  const cache = new VisionCache(dir);
  const saved = await cache.save(new Uint8Array([9]), 'application/octet-stream', { kind: 'avatar' });
  assert.ok(saved?.path.endsWith('.bin'));
});
