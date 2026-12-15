/**
 * 豆包（抖音评论区）外包限流器。
 *
 * 死规则：
 * - 单日 @ 上限 15 次；账号有受限记录时压到 10 次
 * - 两次 @ 间隔不少于 3 分钟
 * - 提问句式每次现编，不重复模板（记录最近 20 条）
 * - 出现「评论太快 / 评论被折叠」等提示 → 当天关闭 @，只保留刷和点赞
 *
 * 状态持久化到 plugin-state/doubao-limiter.json，重启不丢。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface LimiterState {
  /** 计数所在日期 YYYY-MM-DD */
  date: string;
  /** 当天已 @ 次数 */
  count: number;
  /** 上次 @ 的时间戳 */
  lastAt: number;
  /** 最近用过的提问句式（防止重复模板） */
  recentPhrases: string[];
  /** 当天被封（评论太快/折叠）→ 关闭 @ */
  blockedDate?: string;
  /** 账号历史受限记录（30 天内）→ 上限 10 */
  restrictedUntil?: number;
  /** 同一视频 30 分钟内不许重复问：videoId → 上次提问时间 */
  videoCooldowns?: Record<string, number>;
}

export interface LimiterConfig {
  dailyCap: number;
  restrictedCap: number;
  minIntervalMs: number;
  sameVideoCooldownMs: number;
  statePath: string;
}

export const DEFAULT_LIMITER: Omit<LimiterConfig, 'statePath'> = {
  dailyCap: 15,
  restrictedCap: 10,
  minIntervalMs: 3 * 60_000,
  sameVideoCooldownMs: 30 * 60_000,
};

export function todayKey(now = Date.now(), tzOffsetMinutes = 480): string {
  return new Date(now + tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
}

export interface CheckResult {
  allowed: boolean;
  reason?: string;
  remaining: number;
}

export class DoubaoLimiter {
  constructor(
    private readonly cfg: LimiterConfig,
    private data?: LimiterState,
  ) {}

  static async load(cfg: LimiterConfig): Promise<DoubaoLimiter> {
    const empty: LimiterState = { date: todayKey(), count: 0, lastAt: 0, recentPhrases: [], videoCooldowns: {} };
    try {
      const raw = await readFile(cfg.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LimiterState>;
      const merged: LimiterState = { ...empty, ...parsed, recentPhrases: parsed.recentPhrases ?? [], videoCooldowns: parsed.videoCooldowns ?? {} };
      // 跨天：计数归零，但保留受限/封禁记录
      if (merged.date !== todayKey()) {
        merged.date = todayKey();
        merged.count = 0;
      }
      return new DoubaoLimiter(cfg, merged);
    } catch {
      return new DoubaoLimiter(cfg, empty);
    }
  }

  get state(): LimiterState {
    if (!this.data) {
      this.data = { date: todayKey(), count: 0, lastAt: 0, recentPhrases: [] };
    }
    return this.data
  }

  private cap(now: number): number {
    const restricted = this.state.restrictedUntil && this.state.restrictedUntil > now;
    return restricted ? Math.min(this.cfg.dailyCap, this.cfg.restrictedCap) : this.cfg.dailyCap;
  }

  /** 今天还能不能 @。 */
  check(now = Date.now(), videoId?: string): CheckResult {
    const state = this.state;
    if (state.blockedDate === todayKey(now)) {
      return { allowed: false, reason: '今天已经出现「评论太快/被折叠」，@ 功能已关闭，只保留刷和点赞', remaining: 0 };
    }
    const cap = this.cap(now);
    const remaining = Math.max(0, cap - state.count);
    if (remaining <= 0) return { allowed: false, reason: `今天 @ 已达上限 ${cap} 次`, remaining: 0 };
    if (videoId) {
      const last = state.videoCooldowns?.[videoId];
      if (last && now - last < this.cfg.sameVideoCooldownMs) {
        return { allowed: false, reason: `同一个视频 30 分钟内不许重复问（还差 ${Math.ceil((this.cfg.sameVideoCooldownMs - (now - last)) / 60000)} 分钟）`, remaining };
      }
    }
    const wait = state.lastAt + this.cfg.minIntervalMs - now;
    if (state.lastAt > 0 && wait > 0) {
      return { allowed: false, reason: `距离上次 @ 还差 ${Math.ceil(wait / 1000)} 秒（至少间隔 3 分钟）`, remaining };
    }
    return { allowed: true, remaining };
  }

  /** 记一次成功的 @。 */
  record(now = Date.now(), videoId?: string): void {
    const state = this.state;
    state.date = todayKey(now);
    state.count += 1;
    state.lastAt = now;
    if (videoId) {
      state.videoCooldowns = { ...(state.videoCooldowns ?? {}), [videoId]: now };
    }
  }

  /** 出现「评论太快 / 被折叠」等提示：当天关闭 @，并记 30 天受限。 */
  block(now = Date.now()): void {
    const state = this.state;
    state.blockedDate = todayKey(now);
    state.restrictedUntil = now + 30 * 86_400_000;
  }

  /** 记一条用过的提问，避免模板重复。 */
  rememberPhrase(phrase: string): void {
    const state = this.state;
    const trimmed = phrase.trim();
    if (!trimmed) return;
    state.recentPhrases = [trimmed, ...state.recentPhrases.filter((p) => p !== trimmed)].slice(0, 20);
  }

  /** 现编一句提问：随机拼装 + 避开最近用过的句式。 */
  composeQuestion(seed = Date.now()): string {
    const opens = ['家人们', '有个问题', '刷到这条想问问', '刚看到这个', '说真的', '有人懂吗', '离谱啊', '求解答'];
    const subjects = ['这个视频', '这条内容', '评论区', '这个操作', '这个梗', '这波'];
    const tails = ['到底什么情况', '是真事吗', '你们怎么看', '有没有懂的', '这合理吗', '谁能解释下', '是不是我想多了', '这算啥水平'];
    const pick = (arr: string[], salt: number) => arr[Math.abs(seed + salt) % arr.length] ?? arr[0] ?? '';
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const s = seed + attempt * 7919;
      const question = `${pick(opens, s)}，${pick(subjects, s + 1)}${pick(tails, s + 2)}？`;
      if (!this.state.recentPhrases.includes(question)) return question;
    }
    // 实在撞了：加个时间限定
    return `${pick(opens, seed)}，${pick(subjects, seed + 1)}${pick(tails, seed + 2)}？（${new Date(seed).toLocaleTimeString('zh-CN', { hour12: false })}）`;
  }

  async save(): Promise<void> {
    try {
      await mkdir(dirname(this.cfg.statePath), { recursive: true });
      await writeFile(this.cfg.statePath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch {
      /* 持久化失败不阻塞 */
    }
  }
}

/** 评论里的限流提示。 */
export function looksBlocked(text: string): boolean {
  return /评论太快|评论被折叠|操作频繁|请求过于频繁|稍后再评|评论失败|评论已折叠|风险提示|验证一下/.test(text);
}

/** 从评论区文字里挑出豆包的回答（跳过我们自己的提问）。 */
export function pickReply(lines: string[], question: string): string | undefined {
  const q = question.trim();
  const candidates = lines
    .map((l) => l.trim())
    .filter((l) => l.length > 4)
    .filter((l) => !q || !l.includes(q.slice(0, 12)))
    .filter((l) => !/^\d{1,2}:\d{2}$/.test(l))
    .filter((l) => /豆包|总结|综上所述|本条|视频|内容|观点|结论|看法/.test(l));
  if (!candidates.length) return undefined;
  return candidates.sort((a, b) => b.length - a.length)[0];
}
