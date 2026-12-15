/**
 * QQ 会话 ↔ DSH Agent 会话桥。
 *
 * 一个 QQ 私聊 / 群聊对应一个 DSH 会话：
 * 1. 首次消息：`agents.resume()` 尝试恢复持久化会话，失败则 `agents.create()` 新建；
 * 2. 之后消息：直接复用内存里的 agent；
 * 3. 闲置超时：`cancel()` + `dispose()` 回收，下次消息再按同一个 sessionId 恢复。
 *
 * 会话 id 由 sessionKey 哈希得到，所以进程重启后 QQ 里的上下文不会丢。
 */
import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { SnowLumaConfig } from '../config.js';
import type { PluginLogger } from '../logger.js';
import { deriveSessionId, sessionKey, type Scope } from './keys.js';
import type { StatusSnapshot } from './commands.js';

/** 一个活跃的 QQ↔DSH 会话。 */
export interface SessionRecord {
  sessionKey: string;
  sessionId: string;
  scope: Scope;
  peerId: string;
  senderId: string;
  agent: Agent;
  dispose: () => Promise<void>;
  lastActivity: number;
  agentPreset?: string;
}

/** agent-preset 服务的结构子集（可选依赖，宿主没装就跳过）。 */
interface PresetService {
  resolve(id: string): Promise<{ id?: string; broken?: string }>;
  mount(agentCtx: Context, id: string): Promise<void> | void;
}

interface CompactionService {
  compactNow(
    agentCtx: { session: unknown; options: { provider?: string; model?: string }; runMaintenance: Agent['runMaintenance'] },
    signal: AbortSignal,
  ): Promise<{ shadowedSeqs: unknown[]; shadowedTokenCount: number } | null>;
}

export interface GetOrCreateInput {
  selfId: number | undefined;
  scope: Scope;
  peerId: string;
  senderId: string;
}

export class SessionBridge {
  private readonly records = new Map<string, SessionRecord>();
  private readonly sessionIdOverrides = new Map<string, string>();
  private evictTimer: NodeJS.Timeout | null = null;
  /** 宿主默认模型缺失时只提示一次，避免每轮刷日志。 */
  private routeWarned = false;

  constructor(
    private readonly ctx: Context,
    private readonly config: SnowLumaConfig,
    private readonly logger: Required<PluginLogger>,
  ) {}

  /** 开始闲置会话回收。 */
  startEviction(): void {
    if (this.config.sessionIdleTimeout <= 0) return;
    const interval = Math.max(30_000, Math.min(60_000, Math.floor(this.config.sessionIdleTimeout / 2)));
    this.evictTimer = setInterval(() => this.evictIdle(), interval);
    this.evictTimer.unref?.();
  }

  /** 停止计时器并释放所有会话。 */
  async shutdown(): Promise<void> {
    if (this.evictTimer) {
      clearInterval(this.evictTimer);
      this.evictTimer = null;
    }
    await this.disposeAll();
  }

  /** 生成会话键（对外暴露，便于日志/测试）。 */
  keyOf(selfId: number | undefined, scope: Scope, peerId: string): string {
    return sessionKey(selfId, scope, peerId);
  }

  /** 取会话（不存在则恢复/新建）。 */
  async getOrCreate(input: GetOrCreateInput): Promise<SessionRecord> {
    const key = this.keyOf(input.selfId, input.scope, input.peerId);
    const existing = this.records.get(key);
    if (existing) {
      existing.lastActivity = Date.now();
      existing.senderId = input.senderId;
      return existing;
    }

    const sessionId = SessionId(this.currentSessionId(key));
    const live = this.ctx.agents.get(sessionId);
    if (live) {
      const record: SessionRecord = {
        sessionKey: key,
        sessionId,
        scope: input.scope,
        peerId: input.peerId,
        senderId: input.senderId,
        agent: live,
        dispose: async () => {},
        lastActivity: Date.now(),
      };
      this.records.set(key, record);
      return record;
    }

    const { setup, agentPreset } = await this.composePreset(this.config.preset);
    const agentOptions = this.agentOptions();

    try {
      const resumed = await this.ctx.agents.resume({
        resumeSessionId: sessionId,
        ...(agentOptions ? { agentOptions } : {}),
        ...(setup ? { setup } : {}),
      });
      const record: SessionRecord = {
        sessionKey: key,
        sessionId,
        scope: input.scope,
        peerId: input.peerId,
        senderId: input.senderId,
        agent: resumed.agent,
        dispose: () => resumed.dispose(),
        lastActivity: Date.now(),
        ...(agentPreset ? { agentPreset } : {}),
      };
      this.records.set(key, record);
      this.logger.info(`恢复会话: ${key} → ${sessionId}`);
      return record;
    } catch (error) {
      this.logger.info(`无可恢复会话，新建: ${key}（${error instanceof Error ? error.message : String(error)}）`);
    }

    const created = await this.ctx.agents.create({
      sessionId,
      meta: {
        cwd: this.resolveCwd(),
        ...(agentPreset ? { agentPreset } : {}),
      },
      ...(agentOptions ? { agentOptions } : {}),
      ...(setup ? { setup } : {}),
    });
    const record: SessionRecord = {
      sessionKey: key,
      sessionId,
      scope: input.scope,
      peerId: input.peerId,
      senderId: input.senderId,
      agent: created.agent,
      dispose: () => created.dispose(),
      lastActivity: Date.now(),
      ...(agentPreset ? { agentPreset } : {}),
    };
    this.records.set(key, record);
    this.logger.info(`新建会话: ${key} → ${sessionId}`);
    return record;
  }

  /** 按 sessionId 反查记录（出站事件路由用）。 */
  findBySessionId(sessionId: string): SessionRecord | undefined {
    for (const record of this.records.values()) {
      if (record.sessionId === sessionId) return record;
    }
    return undefined;
  }

  /** 按 agent 反查记录（system-prompt 注入用）。 */
  findByAgent(agent: Agent): SessionRecord | undefined {
    for (const record of this.records.values()) {
      if (record.agent === agent) return record;
    }
    return undefined;
  }

  /** 关闭并丢弃会话（下次消息按新 sessionId 重建）。 */
  async remove(key: string): Promise<void> {
    const record = this.records.get(key);
    this.sessionIdOverrides.set(key, randomUUID());
    if (!record) return;
    this.records.delete(key);
    try {
      record.agent.cancel({ kind: 'user' });
    } catch {
      /* 已经空闲/关闭时忽略 */
    }
    await record.dispose().catch(() => {});
    this.logger.info(`会话已重置: ${key}`);
  }

  /** 打断当前轮。 */
  stop(key: string): boolean {
    const record = this.records.get(key);
    if (!record) return false;
    record.agent.cancel({ kind: 'user' });
    return true;
  }

  /** 状态快照。 */
  status(key: string): StatusSnapshot {
    const record = this.records.get(key);
    if (!record) return { active: false, messageCount: 0 };
    const route = this.agentOptions();
    return {
      active: true,
      sessionId: record.sessionId,
      ...(route?.provider ? { provider: route.provider } : {}),
      ...(route?.model ? { model: route.model } : {}),
      ...(record.agentPreset ? { preset: record.agentPreset } : {}),
      messageCount: this.countMessages(record),
      lastActivity: record.lastActivity,
    };
  }

  /** 原地压缩上下文。 */
  async compact(key: string): Promise<{ ok: boolean; message?: string }> {
    const record = this.records.get(key);
    if (!record) return { ok: false, message: '当前没有活动会话' };
    if (record.agent.status !== 'idle') return { ok: false, message: '正在回答中，稍后再试' };

    let compaction: CompactionService | undefined;
    try {
      compaction = this.ctx.get('compaction' as never) as unknown as CompactionService | undefined;
    } catch {
      compaction = undefined;
    }
    if (!compaction?.compactNow) return { ok: false, message: '宿主未启用压缩能力' };

    const route = this.agentOptions();
    try {
      const result = await compaction.compactNow(
        {
          session: record.agent.session,
          options: { ...(route?.provider ? { provider: route.provider } : {}), ...(route?.model ? { model: route.model } : {}) },
          runMaintenance: record.agent.runMaintenance.bind(record.agent),
        },
        new AbortController().signal,
      );
      if (result === null) return { ok: true };
      return { ok: true, message: `已压缩 ${result.shadowedSeqs.length} 条事件（≈${result.shadowedTokenCount} tokens）` };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'summary') return { ok: true };
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 记录一条消息活动（用于状态与回收）。 */
  touch(key: string): void {
    const record = this.records.get(key);
    if (record) record.lastActivity = Date.now();
  }

  /** 释放所有会话。 */
  async disposeAll(): Promise<void> {
    if (this.evictTimer) {
      clearInterval(this.evictTimer);
      this.evictTimer = null;
    }
    const records = [...this.records.values()];
    this.records.clear();
    for (const record of records) {
      try {
        record.agent.cancel({ kind: 'user' });
      } catch {
        /* 忽略 */
      }
    }
    await Promise.allSettled(records.map((record) => record.dispose()));
    if (records.length > 0) this.logger.info(`已释放 ${records.length} 个 QQ 会话`);
  }

  // ── 内部 ────────────────────────────────────────────────────

  private currentSessionId(key: string): string {
    return this.sessionIdOverrides.get(key) ?? deriveSessionId(key);
  }

  private agentOptions(): { provider?: string; model?: string } | undefined {
    return this.resolveRoute();
  }

  /**
   * 解析 agent 的模型路由。
   *
   * 优先用插件配置里的 provider/model；否则向宿主要默认模型（`agentDefaultModel` 服务，
   * 桌面端由 agent-default-model 插件提供）。这一步不能省：宿主的 system prompt 里
   * `deployment:persona-prefix` 会读 `{{model}}`，`agent.options.model` 为空时整轮会失败：
   * `prompt variable "{{model}}" has no value for this assembly`。
   */
  private resolveRoute(): { provider: string; model: string } | undefined {
    if (this.config.provider && this.config.model) {
      return { provider: this.config.provider, model: this.config.model };
    }
    const selection = this.readHostDefaultRoute();
    if (selection) return selection;
    if (!this.routeWarned) {
      this.routeWarned = true;
      this.logger.warn('宿主没有提供默认模型路由（agentDefaultModel），建议在插件配置里显式设置 provider/model');
    }
    return undefined;
  }

  private readHostDefaultRoute(): { provider: string; model: string } | undefined {
    try {
      const service = this.ctx.get('agentDefaultModel' as never) as unknown as
        | { currentSelection?: () => { provider?: string; model?: string } | undefined }
        | undefined;
      const selection = service?.currentSelection?.();
      if (selection?.provider && selection?.model) {
        return { provider: selection.provider, model: selection.model };
      }
    } catch {
      /* 服务未安装：走配置兜底 */
    }
    return undefined;
  }

  /**
   * 解析 Agent 工作目录。
   *
   * 配置优先；否则用宿主的默认工作目录（workingDirectory.defaultDirectory），
   * 再退回进程 cwd。留空会让会话落进 `_no-cwd`，文件类工具行为不可预期。
   */
  private resolveCwd(): string {
    if (this.config.cwd) return this.config.cwd;
    try {
      const service = this.ctx.get('workingDirectory' as never) as unknown as
        | { defaultDirectory?: string }
        | undefined;
      if (typeof service?.defaultDirectory === 'string' && service.defaultDirectory) {
        return service.defaultDirectory;
      }
    } catch {
      /* 服务未安装 */
    }
    return process.cwd();
  }

  private async composePreset(
    presetId: string,
  ): Promise<{ setup?: (agentCtx: Context, agent: Agent) => void; agentPreset?: string }> {
    if (!presetId) return {};
    let presets: PresetService | undefined;
    try {
      presets = this.ctx.get('agentPresets' as never) as unknown as PresetService | undefined;
    } catch {
      presets = undefined;
    }
    if (!presets) {
      this.logger.warn(`配置了 preset=${presetId}，但宿主没有 agentPresets 服务，已忽略`);
      return {};
    }
    try {
      const resolved = await presets.resolve(presetId);
      if (resolved.broken) throw new Error(resolved.broken);
      const id = resolved.id ?? presetId;
      return {
        agentPreset: id,
        setup: (agentCtx: Context) => {
          void presets?.mount(agentCtx, id);
        },
      };
    } catch (error) {
      this.logger.warn(`preset ${presetId} 不可用: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  private countMessages(record: SessionRecord): number {
    let events: readonly { type: string }[];
    try {
      events = record.agent.session.snapshotEvents();
    } catch {
      return 0;
    }
    let count = 0;
    for (const event of events) {
      if (event.type === 'user/message' || event.type === 'assistant/message') count += 1;
    }
    return count;
  }

  private evictIdle(): void {
    const now = Date.now();
    for (const [key, record] of this.records) {
      if (now - record.lastActivity < this.config.sessionIdleTimeout) continue;
      if (record.agent.status !== 'idle') continue;
      this.records.delete(key);
      try {
        record.agent.cancel({ kind: 'user' });
      } catch {
        /* 忽略 */
      }
      void record.dispose().catch(() => {});
      this.logger.info(`会话闲置回收: ${key}`);
    }
  }
}
