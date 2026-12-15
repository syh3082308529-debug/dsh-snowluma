/**
 * 消息去重。
 *
 * 同一事件可能被重复投递（WS 重连、多适配器同时上报、SnowLuma 正向/反向双通道都开着），
 * 按 `message_id` 做短 TTL 去重，避免同一个问题被回答两次。
 */
export class Deduper {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = 5 * 60 * 1000,
    private readonly maxEntries = 2048,
  ) {}

  /** 已见过返回 true；未见过登记后返回 false。 */
  check(id: string, now = Date.now()): boolean {
    this.prune(now);
    const existing = this.seen.get(id);
    if (existing !== undefined && now - existing <= this.ttlMs) return true;
    this.seen.set(id, now);
    if (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next();
      if (!oldest.done) this.seen.delete(oldest.value);
    }
    return false;
  }

  private prune(now: number): void {
    for (const [id, time] of this.seen) {
      if (now - time > this.ttlMs) this.seen.delete(id);
    }
  }
}
