/**
 * 按会话串行化消息处理。
 *
 * 同一个 QQ 会话里连续来消息时，不能并发往一个 agent 里塞 followup：
 * turn 会互相打断。这里用「每条会话一条 Promise 链」把它们排成队，
 * 并限制队深，超出就丢弃并提示用户。
 */
export class KeyQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly counts = new Map<string, number>();

  constructor(private readonly maxQueue: number) {}

  /** 当前排队数量（含正在处理的那条）。 */
  pending(key: string): number {
    return this.counts.get(key) ?? 0;
  }

  /**
   * 入队。
   * @returns accepted=已受理；overflow=队列已满被丢弃
   */
  enqueue(key: string, task: () => Promise<void>): 'accepted' | 'overflow' {
    const count = this.counts.get(key) ?? 0;
    if (count >= this.maxQueue) return 'overflow';
    this.counts.set(key, count + 1);

    const tail = this.tails.get(key) ?? Promise.resolve();
    const next = tail
      .then(() => task())
      .catch(() => {
        /* 任务自身的失败由调用方记录，队列继续 */
      })
      .finally(() => {
        const left = (this.counts.get(key) ?? 1) - 1;
        if (left <= 0) {
          this.counts.delete(key);
          this.tails.delete(key);
        } else {
          this.counts.set(key, left);
        }
      });
    this.tails.set(key, next);
    return 'accepted';
  }

  /** 清空某个会话的排队状态（会话被回收时调用）。 */
  clear(key: string): void {
    this.counts.delete(key);
    this.tails.delete(key);
  }
}
