/**
 * 消息来源标签 + 出站目标解析。
 *
 * 入站：私聊 `[c2c:<id> | <昵称>]`，群聊 `[group:<群号> | <群名> | <发言人>]`。
 * 出站：回复默认回最近一条入站会话；跨会话必须显式 `[target:c2c:<id>]` 或 `[target:group:<id>]`，
 *       目标不存在直接报错，绝不回退到当前会话。
 */
import type { Scope } from './keys.js';

export interface ChatTarget {
  scope: Scope;
  peerId: string;
  label: string;
}

/** 生成来源标签；群聊带群名与发言人。 */
export function sourceLabel(input: { scope: Scope; peerId: string; senderName: string; groupName?: string }): string {
  if (input.scope === 'group') {
    return `[group:${input.peerId} | ${input.groupName ?? input.peerId} | ${input.senderName}]`;
  }
  return `[c2c:${input.peerId} | ${input.senderName}]`;
}

/** 会话 id 形式：c2c:<id> / group:<id>。 */
export function targetId(scope: Scope, peerId: string): string {
  return `${scope === 'group' ? 'group' : 'c2c'}:${peerId}`;
}

/** 解析 `c2c:123` / `group:456` 成 scope+peerId；格式不对返回 undefined。 */
export function parseTargetId(id: string): { scope: Scope; peerId: string } | undefined {
  const m = /^(c2c|group):(.+)$/.exec(String(id ?? '').trim());
  if (!m) return undefined;
  return { scope: m[1] === 'group' ? 'group' : 'private', peerId: m[2] as string };
}

export interface ParsedReplyTarget {
  text: string;
  /** 显式指定的目标（可能不存在，交给 registry 解析）。 */
  target?: string;
  /** 标记写法错误（如空 target）时的错误信息。 */
  error?: string;
}

/** 从回复文本里剥掉 [target:...] / [reply_to:...] / [to:...] 标记。 */
export function parseReplyTarget(text: string): ParsedReplyTarget {
  let target: string | undefined;
  let error: string | undefined;
  const cleaned = String(text ?? '').replace(/\[(?:target|reply_to|to):([^\]]*)\]/gi, (all, body: string) => {
    const value = body.trim();
    if (!value) {
      error = `目标标记为空：${all}`;
      return '';
    }
    if (!target) target = value;
    else if (target !== value) error = `一条回复里出现多个不同目标：${target} / ${value}`;
    return '';
  });
  return { text: cleaned, target, error };
}

/** 会话目标登记表：label → scope/peerId，并记住最近一次入站会话。 */
export class TargetRegistry {
  private readonly byLabel = new Map<string, ChatTarget>();
  private last?: ChatTarget;

  register(target: ChatTarget): void {
    this.byLabel.set(target.label, target);
    this.last = target;
  }

  remember(scope: Scope, peerId: string): ChatTarget {
    const label = targetId(scope, peerId);
    const existing = this.byLabel.get(label);
    if (existing) return existing;
    const created: ChatTarget = { scope, peerId, label };
    this.byLabel.set(label, created);
    return created;
  }

  resolve(label: string): ChatTarget | undefined {
    const direct = this.byLabel.get(label);
    if (direct) return direct;
    const parsed = parseTargetId(label);
    if (!parsed) return undefined;
    const key = targetId(parsed.scope, parsed.peerId);
    const hit = this.byLabel.get(key);
    if (hit) return hit;
    // 已知 scope/peerId 形式但没有登记过 → 视为不存在（不猜）
    return undefined;
  }

  lastTarget(): ChatTarget | undefined {
    return this.last;
  }

  list(): ChatTarget[] {
    return [...this.byLabel.values()];
  }
}

/** 同一会话连续消息只写一次来源标签；换人/换会话重写。 */
export class LabelTracker {
  private readonly last = new Map<string, string>();

  /** 需要写标签时返回 `[..]\n`，否则返回空串。 */
  line(key: string, label: string): string {
    if (this.last.get(key) === label) return '';
    this.last.set(key, label);
    return `${label}\n`;
  }
}
