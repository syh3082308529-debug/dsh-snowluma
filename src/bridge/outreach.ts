/**
 * 自发消息（主动找好友/在群里说话）。
 *
 * 没有任何固定节奏：每隔一段随机时间醒来一次，把「可聊对象」和当前时间交给模型，
 * 由模型自己决定要不要说话、找谁、说什么；不想说就回「沉默」。
 *
 * 安全阀（可在配置里调）：
 * - 随机间隔有上下限；
 * - 每天最多 N 条；
 * - 夜间静默时段；
 * - 同一对象有冷却，避免盯着一个人刷。
 */

/** 自发消息的目标。 */
export interface OutreachTarget {
  kind: 'friend' | 'group';
  id: string;
  label: string;
}

/** 模型给出的决定。 */
export interface OutreachDecision {
  target: OutreachTarget;
  message: string;
}

/** 解析模型回复；不说人话（含「沉默」）返回 undefined。 */
export function parseOutreachReply(text: string, targets: OutreachTarget[]): OutreachDecision | undefined {
  const body = text.trim();
  if (!body) return undefined;
  if (/^沉默$/.test(body) || /^沉默[。.!！]?$/.test(body)) return undefined;

  // 对象: friend:123 / group:456
  const objMatch = /对象\s*[:：]\s*(friend|group)\s*[:：]\s*(\d+)/i.exec(body);
  const contentMatch = /内容\s*[:：]\s*([\s\S]+)/.exec(body);
  if (!objMatch || !contentMatch) return undefined;

  const kind = objMatch[1]!.toLowerCase() as 'friend' | 'group';
  const id = objMatch[2]!;
  const target = targets.find((t) => t.kind === kind && t.id === id);
  if (!target) return undefined;

  const message = contentMatch[1]!
    .replace(/^["'「『]|["'」』]$/g, '')
    .trim()
    .slice(0, 200);
  if (!message) return undefined;
  return { target, message };
}

/** 可聊对象列表（给模型看的文本）。 */
export function renderTargets(targets: OutreachTarget[]): string {
  return targets.map((t) => `${t.kind}:${t.id}（${t.label}）`).join('\n');
}

/** 当前是否处于静默时段；支持跨零点（如 23 点到次日 8 点）。 */
export function inQuietHours(hour: number, start: number, end: number): boolean {
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

/** 随机间隔（毫秒），min 必须 <= max。 */
export function nextDelay(minMs: number, maxMs: number, random: () => number = Math.random): number {
  const lo = Math.max(1000, Math.floor(minMs));
  const hi = Math.max(lo, Math.floor(maxMs));
  return lo + Math.floor(random() * (hi - lo + 1));
}
