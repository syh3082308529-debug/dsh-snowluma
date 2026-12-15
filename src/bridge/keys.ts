/**
 * 会话键与会话 id 派生。
 *
 * 同一个 QQ 私聊/群聊始终映射到同一个 DSH 会话：
 * - sessionKey 用于插件内部查表，可读、可排障；
 * - sessionId 由 sessionKey 做 SHA-256 得到 UUID 形状，保证重启后能恢复同一会话。
 */
import { createHash } from 'node:crypto';

/** 聊天类型。 */
export type Scope = 'private' | 'group';

/** 会话键：`snowluma:<botUin>:<scope>:<peerId>`。 */
export function sessionKey(selfId: string | number | undefined, scope: Scope, peerId: string | number): string {
  return `snowluma:${selfId ?? 'default'}:${scope}:${peerId}`;
}

/** 由会话键派生稳定的 sessionId（UUID v4 形状，但确定可复现）。 */
export function deriveSessionId(key: string): string {
  const hash = createHash('sha256').update(key).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}
