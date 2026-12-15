import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrabStore } from '../dist/bridge/grab.js';

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'grab-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('保存图片返回名字与路径', async () => {
  await withDir(async (dir) => {
    const store = new GrabStore(dir, { maxPerChat: 3, ttlMs: 60000 });
    const saved = await store.save('group:1', png, 'image/png');
    assert.ok(saved?.name.startsWith('grab_'));
    assert.ok(saved?.path.endsWith('.png'));
    assert.deepEqual(store.names(), [saved.name]);
  });
});

test('last 取本会话最近一张', async () => {
  await withDir(async (dir) => {
    const store = new GrabStore(dir, { maxPerChat: 3, ttlMs: 60000 });
    const a = await store.save('group:1', png, 'image/png');
    const b = await store.save('group:1', png, 'image/png');
    const c = await store.save('group:2', png, 'image/png');
    assert.equal(store.recentPath('group:1'), b.path);
    assert.equal(store.recentPath('group:2'), c.path);
    assert.notEqual(a.path, b.path);
    assert.equal(store.recentPath('group:3'), undefined);
  });
});

test('超过 TTL 后 last 失效', async () => {
  await withDir(async (dir) => {
    const store = new GrabStore(dir, { maxPerChat: 3, ttlMs: 10 });
    await store.save('k', png, 'image/png');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.recentPath('k'), undefined);
  });
});

test('每个会话只保留最近 N 张', async () => {
  await withDir(async (dir) => {
    const store = new GrabStore(dir, { maxPerChat: 2, ttlMs: 60000 });
    await store.save('k', png, 'image/png');
    const second = await store.save('k', png, 'image/png');
    const third = await store.save('k', png, 'image/png');
    assert.equal(store.recentPath('k'), third.path);
    assert.ok(second.path);
  });
});
