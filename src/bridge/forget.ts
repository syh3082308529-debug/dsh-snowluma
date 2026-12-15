/**
 * 遗忘曲线：给记忆打强度分，弱的归档成本地文本（不丢，只是不占上下文）。
 *
 * 强度模型：
 *   strength = importance × 0.5^(ageDays / halfLifeDays)
 * importance 由内容决定（主人相关、承诺、长文更高），age 从行首时间戳算。
 * strength 低于阈值 → 从活跃文件里移除，追加到 记忆/遗忘/归档.md。
 */
import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface ForgetConfig {
  enabled: boolean;
  halfLifeDays: number;
  threshold: number;
  maxActive: number;
  archiveDir: string;
}

export interface Score {
  raw: string;
  timestamp: number;
  importance: number;
  strength: number;
  platform: string;
  body: string;
}

const LINE = /^-\s*(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+\[([^\]]+)\]\s*(.*)$/;

export function parseLine(raw: string): { timestamp: number; platform: string; body: string } | undefined {
  const m = LINE.exec(raw.trim());
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s, platform, body] = m;
  const timestamp = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime();
  if (Number.isNaN(timestamp)) return undefined;
  return { timestamp, platform: platform ?? '', body: body ?? '' };
}

export function importanceOf(platform: string, body: string): number {
  let score = 0.18;
  if (/主人|示例用户|100000001/.test(body)) score += 0.32;
  if (/承诺|答应|说好|约定|记住|别忘了/.test(body)) score += 0.28;
  if (/钱|地址|密码|账号|身份|生日/.test(body)) score += 0.18;
  if (body.length > 200) score += 0.08;
  if (platform === '抖音' || platform === '微信') score += 0.04;
  return Math.max(0.05, Math.min(0.95, score));
}

export function strengthOf(score: Pick<Score, 'importance' | 'timestamp'>, now: number, halfLifeDays: number): number {
  const ageDays = Math.max(0, (now - score.timestamp) / 86_400_000);
  return score.importance * Math.pow(0.5, ageDays / Math.max(0.1, halfLifeDays));
}

export function scoreLine(raw: string, now: number, halfLifeDays: number): Score | undefined {
  const parsed = parseLine(raw);
  if (!parsed) return undefined;
  const importance = importanceOf(parsed.platform, parsed.body);
  return {
    raw,
    timestamp: parsed.timestamp,
    platform: parsed.platform,
    body: parsed.body,
    importance,
    strength: strengthOf({ importance, timestamp: parsed.timestamp }, now, halfLifeDays),
  };
}

export interface SweepResult {
  kept: string[];
  forgotten: Score[];
}

/** 把过弱的行挑出来；超过 maxActive 时按强度保留最强的。 */
export function sweepLines(lines: string[], now: number, cfg: ForgetConfig): SweepResult {
  const scored: Score[] = [];
  const untouched: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const score = scoreLine(line, now, cfg.halfLifeDays);
    if (score) scored.push(score);
    else untouched.push(line);
  }
  const keep: Score[] = [];
  const forgotten: Score[] = [];
  for (const score of scored) {
    if (score.strength < cfg.threshold) forgotten.push(score);
    else keep.push(score);
  }
  keep.sort((a, b) => b.strength - a.strength);
  if (keep.length > cfg.maxActive) {
    forgotten.push(...keep.splice(cfg.maxActive));
  }
  const kept = touchedOrder(scored, keep).concat(untouched);
  return { kept, forgotten };
}

/** 保持原文件顺序输出保留下来的行。 */
function touchedOrder(all: Score[], kept: Score[]): string[] {
  const set = new Set(kept.map((item) => item.raw));
  return all.filter((item) => set.has(item.raw)).map((item) => item.raw);
}

export function archivePath(cfg: ForgetConfig): string {
  return join(cfg.archiveDir, '归档.md');
}

export async function archiveForgotten(forgotten: Score[], cfg: ForgetConfig): Promise<void> {
  if (!forgotten.length) return;
  await mkdir(cfg.archiveDir, { recursive: true });
  const file = archivePath(cfg);
  let header = '';
  try {
    await readFile(file, 'utf8');
  } catch {
    header = '# 遗忘归档\n\n从活跃记忆里淡出的内容，原文都在这，想得起就来翻。\n\n';
  }
  const lines = forgotten
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((item) => `- [遗忘][${item.platform}] ${item.raw.replace(/^-\s*/, '')}`)
    .join('\n');
  await appendFile(file, `${header}${lines}\n`, 'utf8');
}

/** 读文件 → 打分 → 归档 → 写回活跃文件。返回归档条数。 */
export async function sweepFile(file: string, now: number, cfg: ForgetConfig): Promise<number> {
  if (!cfg.enabled) return 0;
  let text = '';
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return 0;
  }
  const lines = text.split('\n');
  const { kept, forgotten } = sweepLines(lines, now, cfg);
  if (!forgotten.length) return 0;
  await archiveForgotten(forgotten, cfg);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${kept.join('\n')}\n`, 'utf8');
  return forgotten.length;
}
