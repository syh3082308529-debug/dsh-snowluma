/**
 * 群聊上下文缓冲。
 *
 * 只有被 @ 的那条消息会真正进入 agent；但群友在此之前聊的内容对回答质量很重要，
 * 所以在内存里保留最近 N 条（默认 10 条），在触发时一并塞进 prompt，
 * 触发后清空，避免同一批历史被重复引用。
 */
export interface HistoryEntry {
  senderId: string;
  senderName: string;
  text: string;
  time: number;
}

/** 有上限的群聊历史环形缓冲。 */
export class GroupHistory {
  private readonly store = new Map<string, HistoryEntry[]>();

  constructor(private readonly limit: number) {}

  /** 追加一条；limit<=0 时关闭缓冲。 */
  push(key: string, entry: HistoryEntry): void {
    if (this.limit <= 0) return;
    const list = this.store.get(key) ?? [];
    list.push(entry);
    while (list.length > this.limit) list.shift();
    this.store.set(key, list);
  }

  /** 取出并清空（触发回复时调用）。 */
  take(key: string): HistoryEntry[] {
    const list = this.store.get(key) ?? [];
    this.store.delete(key);
    return list;
  }

  /** 只清空。 */
  clear(key: string): void {
    this.store.delete(key);
  }

  /** 当前缓冲条数（测试/状态展示用）。 */
  size(key: string): number {
    return this.store.get(key)?.length ?? 0;
  }
}

/** 把历史格式化成 prompt 里的一段。 */
export function renderHistory(entries: HistoryEntry[]): string {
  if (entries.length === 0) return '';
  const lines = entries.map((entry) => `[${entry.senderName} (${entry.senderId})] ${entry.text}`);
  return ['[群聊上下文开始]', ...lines, '[群聊上下文结束]', ''].join('\n');
}
