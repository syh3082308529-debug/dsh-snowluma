/**
 * 大肥鱼的「记忆系统」。
 *
 * 全部落成可读的 Markdown，放在 qqdp 下：
 *   记忆/facts.md          长期事实与偏好
 *   记忆/promises.md       承诺与未了事
 *   记忆/people/<uin>.md   人物卡（私聊对象 / 群）
 *   日记/YYYY-MM-DD.md     每天一段日记
 *
 * 每轮对话把「相关记忆」注入 system prompt；她在回复里写标记就会写进文件：
 *   [记:内容]      追加到 facts.md
 *   [人物:内容]    追加到当前对象的人物卡
 *   [承诺:内容]    追加到 promises.md
 *   [日记:内容]    追加到今天的日记
 */

export interface MemoryWrite {
  kind: 'fact' | 'person' | 'promise' | 'diary';
  text: string;
}

export interface MemoryOptions {
  dir: string;
  diaryDir: string;
  promptMaxChars?: number;
  diaryDays?: number;
  /** people/index.json，用来把任意平台账号解析到同一个人。 */
  indexFile?: string;
}

const MEMORY_PATTERN = /\[(记|人物|承诺|日记):([^\]]{1,500})\]/g;

/** 从回复里取出记忆标记；返回清理后的文本和要写入的条目。 */
export function parseMemoryMarkers(text: string): { text: string; writes: MemoryWrite[] } {
  const writes: MemoryWrite[] = [];
  const cleaned = text.replace(MEMORY_PATTERN, (_all, kind: string, body: string) => {
    const value = body.trim();
    if (!value) return '';
    const map: Record<string, MemoryWrite['kind']> = {
      记: 'fact',
      人物: 'person',
      承诺: 'promise',
      日记: 'diary',
    };
    const mapped = map[kind];
    if (!mapped) return '';
    writes.push({ kind: mapped, text: value });
    return '';
  });
  return { text: cleaned, writes };
}

/** 今天的日期（本地）。 */
export function dateKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 截取文本最后 maxChars 个字符（按行对齐）。 */
export function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(-maxChars);
  const nl = sliced.indexOf('\n');
  return nl >= 0 ? sliced.slice(nl + 1) : sliced;
}

/** 最近 days 天的日记（新的在后）。 */
export function recentDiaryPaths(diaryDir: string, days: number, now = new Date()): string[] {
  const paths: string[] = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    paths.push(`${diaryDir}/${dateKey(d)}.md`);
  }
  return paths;
}

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Markdown 记忆库：读出来拼 prompt，写进去落盘。 */
export class PersonaMemory {
  private readonly dir: string;
  private readonly diaryDir: string;
  private readonly promptMaxChars: number;
  private readonly diaryDays: number;
  private readonly indexFile: string | undefined;
  private indexCache: { at: number; accounts: Map<string, string> } | undefined;

  constructor(options: MemoryOptions) {
    this.dir = options.dir;
    this.diaryDir = options.diaryDir;
    this.promptMaxChars = options.promptMaxChars ?? 1600;
    this.diaryDays = options.diaryDays ?? 2;
    this.indexFile = options.indexFile;
  }

  /**
   * 把平台账号（QQ 号、抖音号、微信号…）解析到统一的人物 id。
   * 读 people/index.json，缓存 60 秒；解析不到就原样返回。
   */
  async resolvePerson(peerId: string): Promise<string> {
    if (!this.indexFile) return peerId;
    const now = Date.now();
    if (!this.indexCache || now - this.indexCache.at > 60_000) {
      const accounts = new Map<string, string>();
      try {
        const raw = JSON.parse(await readFile(this.indexFile, 'utf8')) as {
          people?: Record<string, { accounts?: Array<{ id?: string; platform?: string }> }>;
        };
        for (const [personId, person] of Object.entries(raw.people ?? {})) {
          for (const account of person.accounts ?? []) {
            if (account?.id) accounts.set(String(account.id), personId);
          }
        }
      } catch {
        /* 索引缺失就退化成“账号即 person” */
      }
      this.indexCache = { at: now, accounts };
    }
    return this.indexCache.accounts.get(peerId) ?? peerId;
  }

  get factsPath(): string {
    return join(this.dir, 'facts.md');
  }

  get promisesPath(): string {
    return join(this.dir, 'promises.md');
  }

  peoplePath(peerId: string): string {
    return join(this.dir, 'people', `${peerId.replace(/[^0-9A-Za-z_-]/g, '_')}.md`);
  }

  diaryPath(date = new Date()): string {
    return join(this.diaryDir, `${dateKey(date)}.md`);
  }

  private async safeRead(path: string): Promise<string> {
    try {
      return await readFile(path, 'utf8');
    } catch {
      return '';
    }
  }

  /** 拼一段「相关记忆」注入 system prompt；没有记忆返回空串。 */
  async render(peerId: string): Promise<string> {
    const personId = await this.resolvePerson(peerId);
    const personCard =
      personId === peerId ? '' : await this.safeRead(this.peoplePath(personId));
    const [facts, people, promises, past, pastIndex, platform, ...diaries] = await Promise.all([
      this.safeRead(this.factsPath),
      personCard.trim() ? Promise.resolve(personCard) : this.safeRead(this.peoplePath(peerId)),
      this.safeRead(this.promisesPath),
      this.safeRead(join(this.dir, '往事摘要.md')),
      this.safeRead(join(this.dir, '过去聊天记录.md')),
      this.safeRead(join(this.dir, '平台见闻.md')),
      ...recentDiaryPaths(this.diaryDir, this.diaryDays).map((p) => this.safeRead(p)),
    ]);
    const diaryText = diaries.filter(Boolean).join('\n');

    const sections: string[] = [];
    if (facts.trim()) {
      sections.push(`【我的长期记忆】\n${tail(facts.trim(), 900)}`);
    }
    if (people.trim()) {
      sections.push(`【关于当前聊天对象】\n${tail(people.trim(), 450)}`);
    }
    if (promises.trim()) {
      sections.push(`【我答应过的事】\n${tail(promises.trim(), 250)}`);
    }
    if (past.trim()) {
      sections.push(`【往事摘要】\n${tail(past.trim(), 900)}`);
    }
    if (platform.trim()) {
      sections.push(`【我在微信/抖音上看到的】（只读，来自通知和截图）\n${tail(platform.trim(), 900)}`);
    }
    if (pastIndex.trim()) {
      sections.push(`【完整聊天记录在 记忆/记录/（想看就让人说「看 记忆/记录/xxx.md」）】\n${tail(pastIndex.trim(), 300)}`);
    }
    if (diaryText.trim()) {
      sections.push(`【最近几天我记的日记】\n${tail(diaryText.trim(), 700)}`);
    }
    if (sections.length === 0) return '';
    const text = sections.join('\n\n');
    return tail(text, Math.max(this.promptMaxChars, 2400));
  }

  /** 把标记写入记忆文件；kind=person 时写到当前对象的人物卡。 */
  async apply(writes: MemoryWrite[], peerId: string, peerName?: string): Promise<void> {
    const today = dateKey();
    for (const write of writes) {
      const line = write.text.replace(/\s+/g, ' ').trim();
      if (!line) continue;
      try {
        if (write.kind === 'fact') {
          await mkdir(this.dir, { recursive: true });
          await appendFile(this.factsPath, `- ${today} ${line}\n`, 'utf8');
        } else if (write.kind === 'promise') {
          await mkdir(this.dir, { recursive: true });
          await appendFile(this.promisesPath, `- [ ] ${today} ${line}\n`, 'utf8');
        } else if (write.kind === 'person') {
          await mkdir(join(this.dir, 'people'), { recursive: true });
          const path = this.peoplePath(peerId);
          const existing = await this.safeRead(path);
          if (!existing.trim()) {
            await appendFile(path, `# ${peerName ?? peerId}（QQ ${peerId}）\n\n`, 'utf8');
          }
          await appendFile(path, `- ${today} ${line}\n`, 'utf8');
        } else if (write.kind === 'diary') {
          await mkdir(this.diaryDir, { recursive: true });
          const path = this.diaryPath();
          const existing = await this.safeRead(path);
          if (!existing.trim()) {
            await appendFile(path, `# ${today}\n\n`, 'utf8');
          }
          const hhmm = new Date().toTimeString().slice(0, 5);
          await appendFile(path, `- ${hhmm} ${line}\n`, 'utf8');
        }
      } catch {
        /* 记忆写入失败不能影响聊天 */
      }
    }
  }
}
