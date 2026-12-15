/**
 * 每日调用预算 + 开销记账。
 *
 * 记账文件：plugin-state/cost.log（JSONL），按天累计。
 * 预算超了之后，上层应降级：只听音频/只读文字，不截图走视觉。
 */
import { mkdir, appendFile, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type CostKind = 'vision' | 'ocr' | 'asr' | 'a11y' | 'text';

export interface CostEntry {
  time: number;
  kind: CostKind;
  tokens: number;
  note?: string;
}

export interface CostConfig {
  enabled: boolean;
  dailyBudget: number;
  logPath: string;
}

/** 粗略估算：视觉一次截图默认按这么多 token 记（可被真实 usage 覆盖）。 */
export const ESTIMATED_VISION_TOKENS = 1800;

export function todayKey(now: number = Date.now(), tzOffsetMinutes = 480): string {
  const d = new Date(now + tzOffsetMinutes * 60_000);
  return d.toISOString().slice(0, 10);
}

export class CostLedger {
  constructor(private readonly cfg: CostConfig) {}

  /** 记一笔开销；enabled=false 时静默。 */
  async record(kind: CostKind, tokens: number, note?: string): Promise<void> {
    if (!this.cfg.enabled) return;
    const entry: CostEntry = { time: Date.now(), kind, tokens: Math.max(0, Math.round(tokens)), note };
    try {
      await mkdir(dirname(this.cfg.logPath), { recursive: true });
      await appendFile(this.cfg.logPath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {
      /* 记账失败不影响主流程 */
    }
  }

  /** 今天已经花了多少 token。 */
  async todayTokens(now = Date.now()): Promise<number> {
    const key = todayKey(now);
    let total = 0;
    try {
      const text = await readFile(this.cfg.logPath, 'utf8');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as CostEntry;
          if (todayKey(entry.time) === key) total += entry.tokens;
        } catch {
          /* 坏行跳过 */
        }
      }
    } catch {
      return 0;
    }
    return total;
  }

  /** 还能不能花：预算关闭时永远可以。 */
  async canSpend(tokens: number, now = Date.now()): Promise<boolean> {
    if (!this.cfg.enabled || this.cfg.dailyBudget <= 0) return true;
    return (await this.todayTokens(now)) + tokens <= this.cfg.dailyBudget;
  }
}

/** 文本粗估 token：中文约 1 字 1 token，英文按 4 字符 1 token。 */
export function estimateTextTokens(text: string): number {
  const chars = Array.from(text);
  let chinese = 0;
  for (const ch of chars) if (/[\u4e00-\u9fff]/.test(ch)) chinese += 1;
  return Math.ceil(chinese + (chars.length - chinese) / 4);
}
