/**
 * 表情包库 + 回复里的 [sticker:名字] 标记。
 *
 * 思路：不额外注册工具，直接让模型在回复末尾写 `[sticker:笑死]`，
 * 出站时把标记换成真正的图片消息发出去。这样和普通说话共用一条管线，
 * 也不会把「发图」变成一次工具调用往返。
 *
 * 表情包来自两个地方：
 * - 插件自带的 `assets/stickers/`（index.json 里是中文名 → 文件名）
 * - 用户配置的 `stickersDir`，文件名直接当名字（同名以用户目录为准）
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

/** 支持的图片后缀。 */
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

/** 回复切分结果。 */
export type ReplyPart =
  | { type: 'text'; text: string }
  | { type: 'sticker'; name: string; path?: string }
  | { type: 'image'; path: string }
  | { type: 'voice'; text: string }
  | { type: 'qzone'; text: string }
  | { type: 'qzone_like'; tid: string }
  | { type: 'qzone_comment'; tid: string; text: string };

/** 表情包索引。 */
export class StickerLibrary {
  private readonly items = new Map<string, string>();

  /** 读取一个目录：优先 index.json（中文名映射），否则扫描图片文件用文件名当名字。 */
  addDir(dir: string): number {
    if (!dir || !existsSync(dir)) return 0;
    let added = 0;
    const indexFile = join(dir, 'index.json');
    if (existsSync(indexFile)) {
      try {
        const raw = readFileSync(indexFile, 'utf8').replace(/^\uFEFF/, '');
        const map = JSON.parse(raw) as Record<string, string>;
        for (const [name, file] of Object.entries(map)) {
          const path = join(dir, file);
          if (existsSync(path)) {
            this.items.set(name, path);
            added += 1;
          }
        }
      } catch {
        /* 坏索引就退回扫描 */
      }
    }
    try {
      for (const entry of readdirSync(dir)) {
        if (!IMAGE_EXT.has(extname(entry).toLowerCase())) continue;
        const path = join(dir, entry);
        if (!statSync(path).isFile()) continue;
        const name = entry.slice(0, entry.length - extname(entry).length);
        if (!this.items.has(name)) {
          this.items.set(name, path);
          added += 1;
        }
      }
    } catch {
      /* 目录不可读就忽略 */
    }
    return added;
  }

  /** 运行期新增（比如刚抓到的图）。 */
  addFile(name: string, path: string): void {
    if (!name || !path) return;
    this.items.set(name, path);
  }

  /** 所有可用名字。 */
  names(): string[] {
    return [...this.items.keys()];
  }

  /** 按名字取文件；支持模糊包含（比如「笑」匹配「笑死」）。 */
  resolve(name: string): string | undefined {
    const exact = this.items.get(name.trim());
    if (exact) return exact;
    const wanted = name.trim();
    if (!wanted) return undefined;
    for (const [key, path] of this.items) {
      if (key.includes(wanted) || wanted.includes(key)) return path;
    }
    return undefined;
  }

  /** 给 system prompt 用的简短提示（最多列 12 个）。 */
  hint(): string {
    const names = this.names().slice(0, 12);
    if (names.length === 0) return '';
    return `想发表情包时，在回复最后单独写 [sticker:名字]，一次最多一张。可用：${names.join('、')}。`;
  }
}

const STICKER_PATTERN = /\[(sticker|voice|qzone_like|qzone_comment|qzone|img):([^\]]{1,500})\]/gi;

/**
 * 把一段回复切成「文本 / 表情包 / 语音」片段。
 *
 * 标记本身不会出现在文本里；解析不到的表情包会被丢弃（path 为空），
 * 避免 `[sticker:xxx]` 这种原文漏到聊天里。
 */
export function splitReply(text: string, resolve: (name: string) => string | undefined): ReplyPart[] {
  const parts: ReplyPart[] = [];
  let lastIndex = 0;
  STICKER_PATTERN.lastIndex = 0;
  for (let match = STICKER_PATTERN.exec(text); match !== null; match = STICKER_PATTERN.exec(text)) {
    const index = match.index ?? 0;
    const kind = (match[1] ?? '').toLowerCase();
    const body = (match[2] ?? '').trim();
    if (index > lastIndex) parts.push({ type: 'text', text: text.slice(lastIndex, index) });
    if (kind === 'voice') {
      parts.push({ type: 'voice', text: body });
    } else if (kind === 'img') {
      if (body) parts.push({ type: 'image', path: body });
    } else if (kind === 'qzone') {
      parts.push({ type: 'qzone', text: body });
    } else if (kind === 'qzone_like') {
      parts.push({ type: 'qzone_like', tid: body || 'last' });
    } else if (kind === 'qzone_comment') {
      // 格式：tid|内容 或 内容（默认评论最新一条）
      const bar = body.indexOf('|');
      if (bar >= 0) {
        parts.push({ type: 'qzone_comment', tid: body.slice(0, bar).trim() || 'last', text: body.slice(bar + 1).trim() });
      } else {
        parts.push({ type: 'qzone_comment', tid: 'last', text: body });
      }
    } else {
      const path = resolve(body);
      parts.push(path ? { type: 'sticker', name: body, path } : { type: 'sticker', name: body });
    }
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) parts.push({ type: 'text', text: text.slice(lastIndex) });
  return parts.length > 0 ? parts : [{ type: 'text', text }];
}


