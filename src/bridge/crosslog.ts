/**
 * 跨会话上下文：让私聊与群聊互相「看得见」。
 *
 * DSH 里私聊和群聊是两个独立会话（各自的上下文窗口互不相通），
 * 但同一个人在不同场景说的话往往有关联。这里维护一份全局的近期消息时间线：
 * - 在群里回复时，能带上「这位群友私聊里说过的话」；
 * - 私聊回复时，能带上「群里最近聊的内容」。
 *
 * 隐私边界：私聊内容只会注入给本人在群里说话的那一轮，并且 prompt 里明确要求
 * 不要在群里复述私聊内容。
 */
import type { Scope } from './keys.js';

/** 时间线上的一条消息。 */
export interface ChatEntry {
  scope: Scope;
  /** 私聊对方 QQ / 群号。 */
  peerId: string;
  senderId: string;
  senderName: string;
  text: string;
  /** 毫秒时间戳。 */
  time: number;
  /** 自己发的消息（机器人）。 */
  self?: boolean;
}

/** 有上限、带 TTL 的近期消息时间线。 */
export class CrossChatLog {
  private readonly entries: ChatEntry[] = [];

  constructor(
    private readonly limit: number,
    private readonly ttlMs: number,
  ) {}

  /** 记录一条消息；limit<=0 时关闭。 */
  record(entry: ChatEntry): void {
    if (this.limit <= 0) return;
    if (!entry.text?.trim()) return;
    this.entries.push(entry);
    while (this.entries.length > this.limit) this.entries.shift();
  }

  /** 某个用户在私聊里说的话（双向，含机器人回复）。 */
  privateFor(userId: string, now = Date.now()): ChatEntry[] {
    return this.fresh(now).filter((e) => e.scope === 'private' && e.peerId === userId);
  }

  /** 最近的群聊记录：保证带出本人在群里说的最后几条，其余用群里其他人的近况补齐。 */
  groupsFor(userId: string, now = Date.now(), cap = 12): ChatEntry[] {
    const groups = this.fresh(now).filter((e) => e.scope === 'group');
    const fromUser = groups.filter((e) => e.senderId === userId).slice(-3);
    const others = groups.filter((e) => e.senderId !== userId).slice(-Math.max(0, cap - fromUser.length));
    return [...fromUser, ...others].sort((a, b) => a.time - b.time);
  }

  /** 有效（未过期）的记录，按时间升序。 */
  fresh(now = Date.now()): ChatEntry[] {
    const alive = this.entries.filter((e) => now - e.time <= this.ttlMs);
    // 就地裁剪，避免无限增长
    if (alive.length !== this.entries.length) {
      this.entries.length = 0;
      this.entries.push(...alive);
    }
    return alive;
  }

  /** 清空（插件卸载时调用）。 */
  clear(): void {
    this.entries.length = 0;
  }
}

/** 渲染私聊上下文块（供群聊回复使用）。 */
export function renderPrivateContext(entries: ChatEntry[], limit: number): string {
  if (entries.length === 0) return '';
  const selected = entries.slice(-limit);
  const last = selected[selected.length - 1]!;
  const who = last.self ? '我' : last.senderName || last.senderId;
  // 其它会话只给一行摘要，避免串台
  return `[他私下里说过 ${selected.length} 条] 最后：${who}：${oneLine(last.text)}\n（私聊内容，群里不要复述）\n`;
}

/** 渲染群聊上下文块（供私聊回复使用）。 */
export function renderGroupContext(entries: ChatEntry[]): string {
  if (entries.length === 0) return '';
  const last = entries[entries.length - 1]!;
  const where = last.scope === 'group' ? `群${last.peerId}` : '私聊';
  const who = last.self ? '我' : `${last.senderName || last.senderId}`;
  // 其它会话只给一行摘要，避免串台
  return `[群里最近 ${entries.length} 条] 最后：[${where}] ${who}：${oneLine(last.text)}\n`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}
