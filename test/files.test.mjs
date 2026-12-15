import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveInside, listDir, readTextFile, renderListing } from '../dist/bridge/files.js';

const root = join(tmpdir(), 'qqdp-root');

test('路径越界被拒', () => {
  assert.equal(resolveInside(root, '../x'), undefined);
  assert.equal(resolveInside(root, 'a/../../x'), undefined);
  assert.equal(resolveInside(root, 'C:/Windows/win.ini'), undefined);
  assert.ok(resolveInside(root, '日记/2026-10-29.md').endsWith('日记\\2026-10-29.md') || resolveInside(root, '日记/2026-10-29.md').includes('日记'));
});

test('列目录与读文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qqdp-'));
  await mkdir(join(dir, '记忆'));
  await writeFile(join(dir, '记忆', 'facts.md'), 'hello', 'utf8');
  const entries = await listDir(dir, '记忆');
  assert.equal(entries?.length, 1);
  assert.equal(entries?.[0].name, 'facts.md');
  const file = await readTextFile(dir, '记忆/facts.md');
  assert.equal(file?.text, 'hello');
  assert.equal(await readTextFile(dir, 'nope.md'), undefined);
});

test('目录渲染', () => {
  const text = renderListing('记忆', [
    { name: 'facts.md', dir: false, size: 2048 },
    { name: 'people', dir: true, size: 0 },
  ]);
  assert.match(text, /facts\.md \(2 KB\)/);
  assert.match(text, /people\//);
  assert.match(renderListing('', []), /空的/);
});
