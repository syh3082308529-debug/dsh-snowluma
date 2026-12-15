/**
 * 主动轮次标记：让出站侧知道「这一轮是它自己主动开口」。
 *
 * 标记按会话唯一，一轮只消费一次，避免同一条主动消息被当成多次。
 */
export interface ProactiveTurn {
  /** friend / group。 */
  scope: 'private' | 'group';
  /** 群号或对方 QQ。 */
  peerId: string;
  /** 本轮的系统提示，用于排查。 */
  note: string;
  startedAt: number;
}

export class ProactiveTurns {
  private readonly turns = new Map<string, ProactiveTurn>();

  mark(sessionKey: string, turn: ProactiveTurn): void {
    this.turns.set(sessionKey, turn);
  }

  /** 取走标记（消费一次）；没有返回 undefined。 */
  take(sessionKey: string): ProactiveTurn | undefined {
    const turn = this.turns.get(sessionKey);
    if (turn) this.turns.delete(sessionKey);
    return turn;
  }

  /** 只读检查（不清除），用于等待超时后排查。 */
  peek(sessionKey: string): ProactiveTurn | undefined {
    return this.turns.get(sessionKey);
  }

  clear(sessionKey: string): void {
    this.turns.delete(sessionKey);
  }
}

/** 判断一段回复是否表示「这次不想说话」。 */
export function isSilence(text: string): boolean {
  const body = text.trim();
  return body === '' || /^沉默[。.!！]?$/.test(body);
}
