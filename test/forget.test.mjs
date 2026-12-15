import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseLine,
  importanceOf,
  strengthOf,
  scoreLine,
  sweepLines,
  sweepFile,
} from '../dist/bridge/forget.js';

const cfg = {
  enabled: true,
  halfLifeDays: 7,
  threshold: 0.2,
  maxActive: 10,
  archiveDir: '',
};

test('parseLine 能解析平台见闻行', () => {
  const parsed = parseLine('- 2026/11/2 08:52:32 [抖音] 看到了橘猫');
  assert.ok(parsed);
  assert.equal(parsed.platform, '抖音');
  assert.equal(parsed.body, '看到了橘猫');
  assert.equal(new Date(parsed.timestamp).getFullYear(), 2026);
});

test('parseLine 拒绝非记忆行', () => {
  assert.equal(parseLine('# 标题'), undefined);
  assert.equal(parseLine('随便一句话'), undefined);
});

test('主人相关的内容比普通观察重要', () => {
  const plain = importanceOf('抖音', '刷到一个猫');
  const owner = importanceOf('微信', '示例用户 说明天来找我');
  assert.ok(owner > plain);
});

test('强度随时间指数衰减', () => {
  const now = Date.now();
  const fresh = strengthOf({ importance: 0.6, timestamp: now }, now, 7);
  const old = strengthOf({ importance: 0.6, timestamp: now - 7 * 86_400_000 }, now, 7);
  assert.ok(Math.abs(fresh - 0.6) < 1e-9);
  assert.ok(Math.abs(old - 0.3) < 1e-9);
});

test('弱记忆被挑出来，强记忆保留，顺带守住上限', () => {
  const now = Date.now();
  const lines = [
    `- 2026/11/2 10:00:00 [抖音] 很旧的普通记录`,
    `- ${new Date(now).toLocaleString('zh-CN', { hour12: false }).replace(/-/g, '/')} [微信] 示例用户 说好明天见`,
  ];
  const oldLine = `- 2020/1/1 00:00:00 [抖音] 四年前的普通记录`;
  const { kept, forgotten } = sweepLines([oldLine, ...lines], now, cfg);
  assert.ok(forgotten.some((item) => item.body.includes('四年前的普通记录')));
  assert.ok(kept.some((line) => line.includes('示例用户')));
});

test('sweepFile 把忘了的写进归档，活跃文件只留强的', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forget-'));
  const file = join(dir, '平台见闻.md');
  const now = Date.now();
  const fresh = new Date(now).toLocaleString('zh-CN', { hour12: false }).replace(/-/g, '/');
  const content = [`- 2020/1/1 00:00:00 [抖音] 很久以前的事`, `- ${fresh} [微信] 示例用户 说好明天见`].join('\n');
  await (await import('node:fs/promises')).writeFile(file, content + '\n');
  const count = await sweepFile(file, now, { ...cfg, archiveDir: join(dir, '遗忘') });
  assert.equal(count, 1);
  const active = await readFile(file, 'utf8');
  assert.ok(!active.includes('很久以前的事'));
  assert.ok(active.includes('示例用户'));
  const archive = await readFile(join(dir, '遗忘', '归档.md'), 'utf8');
  assert.ok(archive.includes('很久以前的事'));
});
