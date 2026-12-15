/**
 * 滚动摘要：把长会话压成四段摘要，原文按 20 轮归档。
 *
 * - 触发：满 20 轮 / 自上轮摘要后新增超过 40000 字 / 手动
 * - 输出：记忆/遗忘/会话摘要.md（覆盖）+ 摘要历史/日期.md（留档）
 * - 原文：保留最近 20 轮，更早的原样追加到 归档.md
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface TurnEntry {
  i: number;
  role: 'user' | 'assistant';
  text: string;
  at: string;
}

interface RollupState {
  lastSummaryIndex: number;
  manual: boolean;
  summaryAt?: string;
  archivedUpTo?: number;
}

const TURNS_TRIGGER = 20;
const CHARS_TRIGGER = 40_000;
const KEEP_TURNS = 20;

export class Rollup {
  private readonly dir: string;
  private readonly key: string;
  private readonly label: string;
  private readonly transcriptFile: string;
  private readonly stateFile: string;
  private readonly summaryFile: string;
  private readonly historyDir: string;
  private readonly archiveFile: string;

  constructor(dir: string, key: string, label: string) {
    this.dir = dir;
    this.key = key.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    this.label = label;
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(dir, '摘要历史'), { recursive: true });
    this.transcriptFile = join(dir, `原文-${this.key}.jsonl`);
    this.stateFile = join(dir, `.状态-${this.key}.json`);
    this.summaryFile = join(dir, '会话摘要.md');
    this.historyDir = join(dir, '摘要历史');
    this.archiveFile = join(dir, '归档.md');
  }

  private state(): RollupState {
    try {
      return JSON.parse(readFileSync(this.stateFile, 'utf8')) as RollupState;
    } catch {
      return { lastSummaryIndex: 0, manual: false };
    }
  }

  private saveState(s: RollupState): void {
    writeFileSync(this.stateFile, JSON.stringify(s, null, 1), 'utf8');
  }

  entries(): TurnEntry[] {
    if (!existsSync(this.transcriptFile)) return [];
    return readFileSync(this.transcriptFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as TurnEntry;
        } catch {
          return undefined;
        }
      })
      .filter((x): x is TurnEntry => Boolean(x));
  }

  append(role: 'user' | 'assistant', text: string): void {
    const t = String(text ?? '').trim();
    if (!t) return;
    const list = this.entries();
    const next = (list[list.length - 1]?.i ?? 0) + 1;
    appendFileSync(this.transcriptFile, JSON.stringify({ i: next, role, text: t, at: new Date().toISOString() }) + '\n', 'utf8');
  }

  requestManual(): void {
    const s = this.state();
    s.manual = true;
    this.saveState(s);
  }

  sinceSummary(): TurnEntry[] {
    const s = this.state();
    return this.entries().filter((e) => e.i > (s.lastSummaryIndex ?? 0));
  }

  pendingChars(): number {
    return this.sinceSummary().reduce((n, e) => n + e.text.length, 0);
  }

  needsSummary(): boolean {
    const s = this.state();
    if (s.manual) return true;
    const fresh = this.sinceSummary();
    if (fresh.length >= TURNS_TRIGGER) return true;
    return fresh.reduce((n, e) => n + e.text.length, 0) >= CHARS_TRIGGER;
  }

  recent(n = 5): TurnEntry[] {
    return this.entries().slice(-n);
  }

  summaryText(): string {
    try {
      return readFileSync(this.summaryFile, 'utf8');
    } catch {
      return '';
    }
  }

  /** 用模型把 sinceSummary 的内容压成四段；失败返回 false。 */
  async summarize(callModel: (prompt: string) => Promise<string>): Promise<boolean> {
    const fresh = this.sinceSummary();
    if (fresh.length === 0) return false;
    const source = fresh
      .map((e) => `${e.role === 'user' ? '对方' : '我'}：${e.text.replace(/\s+/g, ' ').slice(0, 400)}`)
      .join('\n');
    const prompt = [
      '你要给一段对话写滚动摘要，只根据下面的内容，不要编。',
      '严格输出四段，标题固定，每段不超过三句，写成通顺的人话，不要关键词堆砌：',
      '## 在做什么',
      '## 定过什么',
      '## 还欠什么',
      '## 情绪基调',
      '',
      '对话内容：',
      source.slice(0, 30000),
    ].join('\n');
    let text = '';
    try {
      text = await callModel(prompt);
    } catch {
      return false;
    }
    text = String(text || '').trim();
    if (!text || !text.includes('##')) return false;

    const updatedAt = new Date().toLocaleString('zh-CN', { hour12: false });
    const header = `# 会话摘要（${this.label}）\n\n- 更新时间：${updatedAt}\n- 覆盖轮次：第 1 轮到第 ${fresh[fresh.length - 1]!.i} 轮\n\n`;
    writeFileSync(this.summaryFile, header + text + '\n', 'utf8');

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    writeFileSync(join(this.historyDir, `${stamp}.md`), header + text + '\n', 'utf8');

    const s = this.state();
    s.lastSummaryIndex = fresh[fresh.length - 1]!.i;
    s.manual = false;
    s.summaryAt = new Date().toISOString();
    this.saveState(s);
    this.archiveOlder();
    return true;
  }

  /** 保留最近 20 轮，更早的追加到 归档.md。 */
  private archiveOlder(): void {
    const list = this.entries();
    if (list.length <= KEEP_TURNS) return;
    const cut = list.length - KEEP_TURNS;
    const old = list.slice(0, cut);
    const keep = list.slice(cut);
    if (old.length === 0) return;
    const block = old
      .map((e) => `- [${e.at}] ${e.role === 'user' ? '对方' : '我'}：${e.text}`)
      .join('\n');
    appendFileSync(this.archiveFile, `\n## 归档 ${new Date().toISOString()}（${this.label}）第 ${old[0]!.i}-${old[old.length - 1]!.i} 轮\n\n${block}\n`, 'utf8');
    writeFileSync(this.transcriptFile, keep.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const s = this.state();
    s.archivedUpTo = old[old.length - 1]!.i;
    this.saveState(s);
  }

  renderInjection(): string {
    const summary = this.summaryText().trim();
    const recent = this.recent(5)
      .map((e) => `${e.role === 'user' ? '对方' : '我'}：${e.text.replace(/\s+/g, ' ').slice(0, 200)}`)
      .join('\n');
    return [summary ? `【会话滚动摘要】\n${summary}` : '', recent ? `【最近 5 轮原文】\n${recent}` : '']
      .filter(Boolean)
      .join('\n\n');
  }

  /** 摘要历史文件列表（调试用）。 */
  history(): string[] {
    try {
      return readdirSync(this.historyDir);
    } catch {
      return [];
    }
  }
}
