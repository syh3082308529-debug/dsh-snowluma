/** DSH 会话归档：读 .zstd 会话文件、检索原文、导出 Markdown。 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ROOT = join(homedir(), '.dsh', 'sessions');
const cache = new Map<string, { mtime: number; events: Array<Record<string, unknown>> }>();

export interface SessionInfo {
  id: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  file: string;
  project: string;
  messages: number;
}

function decompress(file: string): string {
  const buf = readFileSync(file);
  const offs: number[] = [];
  let i = 0;
  while ((i = buf.indexOf(MAGIC, i)) >= 0) {
    offs.push(i);
    i += 4;
  }
  let text = '';
  for (let k = 0; k < offs.length; k += 1) {
    const s = offs[k]!;
    const e = offs[k + 1] ?? buf.length;
    try {
      text += zstdDecompressSync(buf.subarray(s, e)).toString('utf8');
    } catch {
      /* skip bad frame */
    }
  }
  return text;
}

function eventsOf(file: string): Array<Record<string, unknown>> {
  const mtime = statSync(file).mtimeMs;
  const hit = cache.get(file);
  if (hit && hit.mtime === mtime) return hit.events;
  const events: Array<Record<string, unknown>> = [];
  for (const line of decompress(file).split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      /* ignore */
    }
  }
  cache.set(file, { mtime, events });
  return events;
}

function textOf(data: unknown): string {
  const msg = (data as { message?: unknown; content?: unknown })?.message ?? (data as { content?: unknown })?.content ?? data;
  if (typeof msg === 'string') return msg;
  const obj = msg as { content?: unknown } | unknown[];
  const parts = Array.isArray(obj) ? obj : Array.isArray((obj as { content?: unknown })?.content) ? ((obj as { content?: unknown[] }).content ?? []) : [];
  return parts
    .filter((p): p is { type?: string; text?: string } => Boolean(p) && typeof p === 'object')
    .filter((p) => p.type === 'text')
    .map((p) => String(p.text ?? ''))
    .join('')
    .trim();
}

/** 列出最近的会话（按文件更新时间倒序）。 */
export function listSessions(limit = 20): SessionInfo[] {
  if (!existsSync(ROOT)) return [];
  const out: SessionInfo[] = [];
  for (const proj of readdirSync(ROOT, { withFileTypes: true })) {
    if (!proj.isDirectory()) continue;
    const projDir = join(ROOT, proj.name);
    for (const sess of readdirSync(projDir, { withFileTypes: true })) {
      if (!sess.isDirectory()) continue;
      const file = join(projDir, sess.name, 'session.v4.jsonl.zstd');
      if (!existsSync(file)) continue;
      try {
        const st = statSync(file);
        out.push({ id: sess.name, cwd: '', createdAt: 0, updatedAt: st.mtimeMs, file, project: proj.name, messages: 0 });
      } catch {
        /* ignore */
      }
    }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out.slice(0, limit);
}

/** 按关键词检索原文（user/assistant 消息）。 */
export function searchSessions(query: string, limit = 20): Array<{ session: string; role: string; at: number; text: string }> {
  const q = String(query ?? '').trim();
  if (!q) return [];
  const results: Array<{ session: string; role: string; at: number; text: string }> = [];
  for (const s of listSessions(50)) {
    let events: Array<Record<string, unknown>> = [];
    try {
      events = eventsOf(s.file);
    } catch {
      continue;
    }
    for (const e of events) {
      const type = String(e.type ?? '');
      if (type !== 'user/message' && type !== 'assistant/message') continue;
      const text = textOf(e.data);
      if (!text || !text.includes(q)) continue;
      results.push({ session: s.id, role: type === 'user/message' ? 'user' : 'assistant', at: Number(e.time ?? 0), text: text.slice(0, 400) });
      if (results.length >= limit) return results;
    }
  }
  return results;
}

/** 导出一个会话来 Markdown，返回文件路径。 */
export function exportSession(id: string, outDir: string): string | undefined {
  const target = listSessions(100).find((s) => s.id === id || s.file.includes(id));
  if (!target) return undefined;
  const events = eventsOf(target.file);
  const meta = events.find((e) => e.type === 'session') ?? {};
  const lines = [
    `# 会话 ${String(meta.id ?? target.id)}`,
    '',
    `- 项目：${String(meta.cwd ?? target.project)}`,
    `- 开始：${meta.createdAt ? new Date(Number(meta.createdAt)).toLocaleString('zh-CN', { hour12: false }) : ''}`,
    `- 源文件：${target.file}`,
    '',
    '## 对话',
    '',
  ];
  for (const e of events) {
    const type = String(e.type ?? '');
    if (type !== 'user/message' && type !== 'assistant/message') continue;
    const text = textOf(e.data);
    if (!text) continue;
    const when = e.time ? new Date(Number(e.time)).toLocaleString('zh-CN', { hour12: false }) : '';
    lines.push(`### ${type === 'user/message' ? '你' : '大肥鱼'}${when ? `（${when}）` : ''}`, '', text.slice(0, 4000), '');
  }
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `${basename(target.id)}.md`);
  writeFileSync(file, lines.join('\n'), 'utf8');
  return file;
}
