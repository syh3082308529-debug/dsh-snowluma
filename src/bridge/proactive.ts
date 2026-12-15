/**
 * 群聊主动接话策略。
 *
 * 「@ 才说话」太木，但每条都抢话又吵又烧钱，所以给一个可调的中间档：
 * - 关键词（比如机器人昵称）命中 → 一定接；
 * - 有冷却时间，刚说过就闭嘴；
 * - 其余按概率随机接一句；
 * - 太短的补充语（"嗯""哈"）不接。
 *
 * 纯函数 + 显式 random，方便测试和调参。
 */

export interface ChimeInConfig {
  /** 随机接话概率，0 表示只靠关键词/被 @。 */
  chance: number;
  /** 两次主动接话的最小间隔（毫秒）。 */
  cooldownMs: number;
  /** 少于这个字符数的消息不接（有图片则不受限）。 */
  minChars: number;
  /** 命中任一关键词就必定接话（大小写敏感，按原文匹配）。 */
  keywords: string[];
}

/** 每个群的接话状态。 */
export class ChimeInGate {
  private readonly lastAt = new Map<string, number>();

  constructor(private readonly config: ChimeInConfig) {}

  /**
   * 判断这条群消息要不要主动接。
   *
   * @param key - 会话键（每个群独立冷却）
   * @param text - 已解析的纯文本
   * @param imageCount - 图片数量
   * @param now - 当前时间戳
   * @param random - 随机源，默认 Math.random，测试可注入
   */
  allow(
    key: string,
    text: string,
    imageCount: number,
    now = Date.now(),
    random: () => number = Math.random,
  ): boolean {
    const trimmed = text.trim();
    if (imageCount === 0 && trimmed.length < Math.max(1, this.config.minChars)) return false;

    const hitKeyword = this.config.keywords.some((word) => word.length > 0 && trimmed.includes(word));
    if (hitKeyword) {
      this.lastAt.set(key, now);
      return true;
    }

    const last = this.lastAt.get(key);
    if (last !== undefined && now - last < this.config.cooldownMs) return false;
    if (this.config.chance <= 0) return false;
    if (random() >= this.config.chance) return false;

    this.lastAt.set(key, now);
    return true;
  }

  /** 群被回收/重置时清掉状态。 */
  clear(key: string): void {
    this.lastAt.delete(key);
  }
}
