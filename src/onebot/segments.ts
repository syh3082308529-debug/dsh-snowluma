/**
 * OneBot 消息段解析：把 array / string 两种 `message` 形态都归一成「纯文本 + 元信息」。
 *
 * QQ 消息里对模型有意义的东西主要有四类：文本、@、图片、引用。
 * 这里只保留这四类，其余段（表情、卡片、转发…）降级成占位标签，避免把 JSON 塞进 prompt。
 */
import type { MessageContent, MessageSegment } from './types.js';

/** 解析结果。 */
export interface ParsedMessage {
  /** 去掉 @ 段后的纯文本（保留其他占位标签）。 */
  text: string;
  /** 是否 @ 了机器人自己。 */
  mentionedSelf: boolean;
  /** 被 @ 的其他人（QQ 号或昵称），用于群聊上下文。 */
  mentions: string[];
  /** 被 @ 的其他人的 QQ 号（用于取头像等）。 */
  mentionIds: string[];
  /** 图片：优先 url，其次本地 file 路径。 */
  images: string[];
  /** 语音：记录 file id 和下载 url，便于让 OneBot 服务端转码。 */
  voices: Array<{ file?: string; url?: string }>;
  /** 引用回复的消息 id。 */
  replyToId?: string;
}

/** CQ 码反转义（`&#91;` 之类）。 */
export function unescapeCq(text: string): string {
  return text
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&amp;/g, '&');
}

/** 解析 CQ 码参数串（`,key=value,key=value`）。 */
function parseCqParams(raw: string): Record<string, string> {
  const params: Record<string, string> = {};
  if (!raw) return params;
  for (const part of raw.split(',')) {
    if (!part) continue;
    const index = part.indexOf('=');
    if (index < 0) continue;
    params[part.slice(0, index)] = unescapeCq(part.slice(index + 1));
  }
  return params;
}

const CQ_PATTERN = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^\]]*)?)\]/g;

/** 把单个段/占位信息并入结果。 */
function applySegment(
  result: ParsedMessage,
  type: string,
  data: Record<string, unknown>,
  selfId: string | undefined,
): void {
  switch (type) {
    case 'text': {
      const text = typeof data.text === 'string' ? data.text : '';
      if (text) result.text += text;
      return;
    }
    case 'at': {
      const qq = String(data.qq ?? '');
      if (qq && qq === selfId) {
        result.mentionedSelf = true;
        return;
      }
      if (qq === 'all') {
        result.mentions.push('@全体成员');
        return;
      }
      const name = typeof data.name === 'string' && data.name ? data.name : qq;
      result.mentions.push(name);
      if (/^[1-9]\d*$/.test(qq)) result.mentionIds.push(qq);
      return;
    }
    case 'image': {
      const url = typeof data.url === 'string' ? data.url : '';
      const file = typeof data.file === 'string' ? data.file : '';
      const source = url || file;
      if (source) result.images.push(source);
      result.text += '[图片]';
      return;
    }
    case 'reply': {
      const id = data.id;
      if (id !== undefined && id !== null) result.replyToId = String(id);
      return;
    }
    case 'face':
      return;
    case 'record': {
      const source =
        (typeof data.url === 'string' && data.url) ||
        (typeof data.file === 'string' && data.file) ||
        (typeof data.base64 === 'string' && `base64://${data.base64}`) ||
        '';
      const fileId = typeof data.file === 'string' ? data.file : '';
      const url = typeof data.url === 'string' ? data.url : '';
      if (fileId || url) result.voices.push({ file: fileId || undefined, url: url || undefined });
      result.text += '[语音]';
      return;
    }
    case 'video':
      result.text += '[视频]';
      return;
    case 'file': {
      const name = typeof data.name === 'string' ? data.name : '';
      result.text += name ? `[文件 ${name}]` : '[文件]';
      return;
    }
    case 'forward':
      result.text += '[聊天记录]';
      return;
    case 'json':
    case 'xml':
      result.text += '[卡片消息]';
      return;
    default:
      result.text += `[${type}]`;
  }
}

/**
 * 解析一条 OneBot 消息。
 *
 * @param message - 事件里的 `message`（array 或 string）
 * @param selfId - 机器人自身 QQ 号，用于识别 @我
 */
export function parseMessage(message: MessageContent, selfId: string | number | undefined): ParsedMessage {
  const self = selfId === undefined ? undefined : String(selfId);
  const result: ParsedMessage = { text: '', mentionedSelf: false, mentions: [], mentionIds: [], images: [], voices: [] };

  if (Array.isArray(message)) {
    for (const segment of message as MessageSegment[]) {
      const data = (segment?.data ?? {}) as Record<string, unknown>;
      applySegment(result, segment?.type ?? 'unknown', data, self);
    }
  } else if (typeof message === 'string') {
    let lastIndex = 0;
    CQ_PATTERN.lastIndex = 0;
    for (let match = CQ_PATTERN.exec(message); match !== null; match = CQ_PATTERN.exec(message)) {
      const index = match.index ?? 0;
      if (index > lastIndex) {
        result.text += unescapeCq(message.slice(lastIndex, index));
      }
      const type = match[1] ?? 'unknown';
      const params = parseCqParams(match[2] ?? '');
      applySegment(result, type, params, self);
      lastIndex = index + match[0].length;
    }
    if (lastIndex < message.length) {
      result.text += unescapeCq(message.slice(lastIndex));
    }
  }

  result.text = result.text.trim();
  return result;
}

/**
 * 按字符上限切分文本，尽量在换行/代码块边界断开。
 *
 * QQ 单条消息有长度上限（不同客户端/版本不同，保守取 1500 字符）。
 * 代码块被切开时会在上一段补 ```、下一段补开头的 fence，避免渲染错乱。
 */
export function chunkText(text: string, limit: number): string[] {
  const max = Math.max(64, Math.floor(limit));
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  if (normalized.length <= max) return [normalized];

  const lines = normalized.split('\n');
  const chunks: string[] = [];
  let current: string[] = [];
  let fenceOpen: string | null = null;

  const currentText = (): string => current.join('\n');

  const push = (): void => {
    const body = current.join('\n').trimEnd();
    if (body.trim()) chunks.push(body);
    current = [];
  };

  const startNewChunk = (): void => {
    if (fenceOpen) {
      const body = current.join('\n').trimEnd();
      if (body.trim()) chunks.push(`${body}\n\`\`\``);
      current = [fenceOpen];
    } else {
      push();
    }
  };

  for (const line of lines) {
    const fenceLine = /^\s*```/.test(line);
    const projected = currentText().length === 0 ? line.length : currentText().length + line.length + 1;

    if (current.length > 0 && projected > max) {
      startNewChunk();
      if (fenceLine) {
        current.push(line);
        fenceOpen = fenceOpen ? null : line;
        continue;
      }
    }

    if (fenceLine) {
      current.push(line);
      fenceOpen = fenceOpen ? null : line;
      continue;
    }

    if (line.length > max) {
      // 超长单行：按字符硬切
      let rest = line;
      while (rest.length > max) {
        current.push(rest.slice(0, max));
        if (fenceOpen) {
          const body = current.join('\n');
          chunks.push(`${body}\n\`\`\``);
          current = [fenceOpen];
        } else {
          push();
        }
        rest = rest.slice(max);
      }
      if (rest) current.push(rest);
      continue;
    }

    current.push(line);
  }
  push();
  return chunks;
}
