/**
 * qqdp 文件读取（给没有文件工具的 agent 兜底）。
 *
 * 所有路径都被限制在 qqdp 根目录内：`..` 越界、绝对路径外部一律拒绝。
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative } from 'node:path';

/** 把相对路径解析到根目录内；越界返回 undefined。 */
export function resolveInside(root: string, rel: string): string | undefined {
  const raw = String(rel ?? '').trim().replace(/\\/g, '/');
  if (!raw || raw.includes('\u0000')) return undefined;
  const cleaned = raw.replace(/^\.\/+/, '');
  const absolute = isAbsolute(cleaned) ? normalize(cleaned) : normalize(join(root, cleaned));
  const relToRoot = relative(normalize(root), absolute);
  if (relToRoot.startsWith('..') || isAbsolute(relToRoot)) return undefined;
  return absolute;
}

export interface DirEntry {
  name: string;
  dir: boolean;
  size: number;
}

/** 列目录（不递归）。 */
export async function listDir(root: string, rel = ''): Promise<DirEntry[] | undefined> {
  const target = resolveInside(root, rel || '.');
  if (!target) return undefined;
  try {
    const entries = await readdir(target, { withFileTypes: true });
    const result: DirEntry[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      let size = 0;
      if (entry.isFile()) {
        try {
          size = (await stat(join(target, entry.name))).size;
        } catch {
          size = 0;
        }
      }
      result.push({ name: entry.name, dir: entry.isDirectory(), size });
    }
    return result.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  } catch {
    return undefined;
  }
}

/** 读文本文件（限制大小）；不存在/越界返回 undefined。 */
export async function readTextFile(
  root: string,
  rel: string,
  maxBytes = 512 * 1024,
): Promise<{ path: string; text: string; truncated: boolean } | undefined> {
  const target = resolveInside(root, rel);
  if (!target) return undefined;
  try {
    const info = await stat(target);
    if (!info.isFile() || info.size > maxBytes) return undefined;
    const text = await readFile(target, 'utf8');
    return { path: target, text, truncated: false };
  } catch {
    return undefined;
  }
}

/** 渲染目录列表成一段文字。 */
export function renderListing(rel: string, entries: DirEntry[]): string {
  const where = rel ? `qqdp/${rel}` : 'qqdp';
  if (entries.length === 0) return `${where} 是空的。`;
  const lines = [`${where} 里有 ${entries.length} 项：`];
  for (const entry of entries.slice(0, 40)) {
    lines.push(entry.dir ? `- ${entry.name}/` : `- ${entry.name} (${Math.max(1, Math.round(entry.size / 1024))} KB)`);
  }
  if (entries.length > 40) lines.push(`…还有 ${entries.length - 40} 项`);
  return lines.join('\n');
}
