/**
 * 访问控制：谁能触发机器人。
 *
 * - `disabled`：完全不响应；
 * - `allowlist`：只响应白名单里的 QQ 号 / 群号；
 * - `open`：不限制（默认，个人自用场景常见）。
 */
import type { AccessMode, SnowLumaConfig } from '../config.js';
import type { Scope } from './keys.js';

export interface AccessDecision {
  allowed: boolean;
  /** 拒绝原因（写日志用，不回给用户，避免探测）。 */
  reason?: string;
}

function decide(mode: AccessMode, allow: string[], id: string): AccessDecision {
  if (mode === 'disabled') return { allowed: false, reason: 'disabled' };
  if (mode === 'allowlist') {
    return allow.includes(id) ? { allowed: true } : { allowed: false, reason: 'not-in-allowlist' };
  }
  return { allowed: true };
}

/** 判断这条私聊/群聊是否放行。 */
export function checkAccess(
  config: Pick<SnowLumaConfig, 'access'>,
  scope: Scope,
  peerId: string,
): AccessDecision {
  return scope === 'private'
    ? decide(config.access.c2cMode, config.access.c2cAllow, peerId)
    : decide(config.access.groupMode, config.access.groupAllow, peerId);
}
