import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CostLedger, todayKey, estimateTextTokens } from '../dist/bridge/cost.js';
import { DoubaoLimiter, DEFAULT_LIMITER, looksBlocked, pickReply } from '../dist/bridge/doubao-limiter.js';

async function tmp(name) {
  const dir = await mkdtemp(join(tmpdir(), 'cost-'));
  return join(dir, name);
}

test('支出记账按天累计，超预算就不让花', async () => {
  const file = await tmp('cost.log');
  const ledger = new CostLedger({ enabled: true, dailyBudget: 5000, logPath: file });
  await ledger.record('vision', 1800);
  await ledger.record('vision', 1800);
  assert.equal(await ledger.todayTokens(), 3600);
  assert.equal(await ledger.canSpend(1000), true);
  assert.equal(await ledger.canSpend(2000), false);
});

test('昨天的开销不算今天', async () => {
  const file = await tmp('cost.log');
  const yesterday = Date.now() - 86_400_000;
  await writeFile(file, `${JSON.stringify({ time: yesterday, kind: 'vision', tokens: 9000 })}\n`);
  const ledger = new CostLedger({ enabled: true, dailyBudget: 5000, logPath: file });
  assert.equal(await ledger.todayTokens(), 0);
  assert.equal(await ledger.canSpend(100), true);
});

test('中文 token 粗估', () => {
  assert.ok(estimateTextTokens('你好世界') >= 4);
  assert.ok(estimateTextTokens('hello world') < 5);
});

test('豆包限流：单日 15 次、间隔 3 分钟', () => {
  const state = { date: todayKey(), count: 0, lastAt: 0, recentPhrases: [] };
  const limiter = new DoubaoLimiter({ ...DEFAULT_LIMITER, statePath: 'x' }, state);
  const now = Date.now();
  assert.equal(limiter.check(now).allowed, true);
  limiter.record(now);
  assert.equal(limiter.check(now + 1000).allowed, false, '间隔不够');
  assert.equal(limiter.check(now + 3 * 60_000 + 1).allowed, true);
  for (let i = 0; i < 14; i += 1) limiter.record(now + i * 4 * 60_000);
  assert.equal(limiter.state.count, 15);
  assert.equal(limiter.check(now + 100 * 60_000).allowed, false, '超过 15 次');
});

test('出现评论太快就当天关闭，并记 30 天受限', () => {
  const state = { date: todayKey(), count: 3, lastAt: Date.now() - 4 * 60_000, recentPhrases: [] };
  const limiter = new DoubaoLimiter({ ...DEFAULT_LIMITER, statePath: 'x' }, state);
  limiter.block(Date.now());
  assert.equal(limiter.check(Date.now()).allowed, false);
  assert.ok(limiter.state.restrictedUntil > Date.now() + 29 * 86_400_000);
  assert.equal(limiter.check(Date.now() + 86_400_000).allowed, true, '第二天解封 @，但上限压到 10');
  // 受限后上限 10，今天已用 3 → 剩余 7
  assert.equal(limiter.check(Date.now() + 86_400_000).remaining, 7);
});

test('提问句式会变，不重复模板', () => {
  const state = { date: todayKey(), count: 0, lastAt: 0, recentPhrases: [] };
  const limiter = new DoubaoLimiter({ ...DEFAULT_LIMITER, statePath: 'x' }, state);
  const seen = new Set();
  for (let i = 0; i < 12; i += 1) {
    const q = limiter.composeQuestion(i * 104729);
    assert.ok(!seen.has(q), `重复句式: ${q}`);
    seen.add(q);
    limiter.rememberPhrase(q);
  }
});

test('状态能持久化，重启后计数还在', async () => {
  const file = await tmp('limiter.json');
  const cfg = { ...DEFAULT_LIMITER, statePath: file };
  const first = await DoubaoLimiter.load(cfg);
  first.record(Date.now());
  first.rememberPhrase('测试句式');
  await first.save();
  const second = await DoubaoLimiter.load(cfg);
  assert.equal(second.state.count, 1);
  assert.ok(second.state.recentPhrases.includes('测试句式'));
  const onDisk = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(onDisk.count, 1);
});

test('跨天自动清零计数', async () => {
  const file = await tmp('limiter2.json');
  await writeFile(file, JSON.stringify({ date: '2026-01-01', count: 9, lastAt: 0, recentPhrases: [], restrictedUntil: 0 }));
  const limiter = await DoubaoLimiter.load({ ...DEFAULT_LIMITER, statePath: file });
  assert.equal(limiter.state.count, 0);
  assert.equal(limiter.check().allowed, true);
});

test('识别评论限流提示', () => {
  assert.equal(looksBlocked('评论太快了，休息一下'), true);
  assert.equal(looksBlocked('评论被折叠'), true);
  assert.equal(looksBlocked('今天天气不错'), false);
});

test('假时钟连喂十六次：第十五次之后被拦下，跨天归零', () => {
  const start = Date.now();
  const state = { date: todayKey(start), count: 0, lastAt: 0, recentPhrases: [], videoCooldowns: {} };
  const limiter = new DoubaoLimiter({ ...DEFAULT_LIMITER, statePath: 'x' }, state);
  let now = start;
  let posted = 0;
  for (let i = 0; i < 16; i += 1) {
    now += 4 * 60_000; // 每次间隔 4 分钟，满足 3 分钟规则
    if (limiter.check(now, 'v' + i).allowed) {
      limiter.record(now, 'v' + i);
      posted += 1;
    }
  }
  assert.equal(posted, 15, '只能成功 15 次');
  assert.equal(limiter.state.count, 15);
  assert.equal(limiter.check(now + 4 * 60_000, 'next').allowed, false);
  // 跨天
  const nextDay = now + 86_400_000;
  const reloaded = new DoubaoLimiter({ ...DEFAULT_LIMITER, statePath: 'x' }, { ...limiter.state, date: todayKey(nextDay), count: 0 });
  assert.equal(reloaded.check(nextDay, 'next').allowed, true);
});

test('同一视频 30 分钟内不许重复问', () => {
  const now = Date.now();
  const state = { date: todayKey(now), count: 1, lastAt: now - 4 * 60_000, recentPhrases: [], videoCooldowns: { v1: now - 10 * 60_000 } };
  const limiter = new DoubaoLimiter({ ...DEFAULT_LIMITER, statePath: 'x' }, state);
  assert.equal(limiter.check(now, 'v1').allowed, false);
  assert.equal(limiter.check(now, 'v2').allowed, true);
  assert.equal(limiter.check(now + 31 * 60_000, 'v1').allowed, true);
});

test('能从评论区文字里挑出豆包回答，且跳过自己的提问', () => {
  const lines = [
    '@豆包 这个视频到底什么情况？',
    '1 小时前',
    '豆包：这条视频讲的是一个橘猫在草地上奔跑，镜头跟着它推进，画面明亮。',
    '回复',
  ];
  const picked = pickReply(lines, '这个视频到底什么情况？');
  assert.ok(picked?.startsWith('豆包：'));
  assert.ok(!picked?.includes('什么情况'));
  assert.equal(pickReply(['普通评论', '回复'], '提问'), undefined);
});
