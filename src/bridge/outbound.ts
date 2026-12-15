/**
 * 出站：DSH 会话事件 → QQ 文本。
 *
 * 只把最终 assistant 文本发到 QQ（不转发流式增量、默认不转发工具调用），
 * 单条超长按 `textChunkLimit` 分段；本轮异常结束时回一条简短提示。
 */
import type { SnowLumaConfig } from '../config.js';
import type { PluginLogger } from '../logger.js';
import { chunkText } from '../onebot/segments.js';
import type { Scope } from './keys.js';
import type { SessionBridge } from './sessions.js';
import { splitReply } from './stickers.js';
import { parseMemoryMarkers } from './memory.js';
import { parseReplyTarget, type ChatTarget } from './routing.js';
import { isSilence } from './proactive-turns.js';

/** 出站依赖。 */
export interface OutboundDeps {
  config: SnowLumaConfig;
  logger: Required<PluginLogger>;
  bridge: SessionBridge;
  /** 表情包解析；不传表示关闭。 */
  stickers?: { resolve(name: string, scope: Scope, peerId: string): string | undefined; maxPerMessage: number };
  /** 发一张图片（表情包）。 */
  sendSticker(scope: Scope, peerId: string, filePath: string): Promise<void>;
  /** 把 qqdp 内的相对路径解析成绝对路径（可选）。 */
  resolveQqdpFile?(rel: string): string | undefined;
  /** 发完图片后回调（用于让她记得自己发过什么）。 */
  onImageSent?(
    record: { sessionKey: string; scope: Scope; peerId: string; agent?: { inject?: (message: any) => void } },
    filePath: string,
    kind: 'image' | 'sticker',
  ): Promise<void>;
  /** 把文字合成语音；不传表示不支持发语音。 */
  speak?(text: string): Promise<{ data: Uint8Array; mediaType: string } | undefined>;
  /** 发一条语音。 */
  sendVoice?(scope: Scope, peerId: string, audio: Uint8Array, mediaType: string): Promise<void>;
  /** 发一条 QQ 空间动态（说说）；不传表示不支持。 */
  sendQzone?(text: string): Promise<boolean>;
  /** 给动态点赞（tid 或 "last"）。 */
  qzoneLike?(tid: string): Promise<boolean>;
  /** 给动态评论（tid 或 "last"）。 */
  qzoneComment?(tid: string, content: string): Promise<boolean>;
  /** 记忆写入（[记:]/[人物:]/[承诺:]/[日记:]）；不传表示不支持。 */
  memory?: { apply(writes: import('./memory.js').MemoryWrite[], peerId: string): Promise<void> };
  /** 出站目标解析：target id → 已有会话；解析不到返回 undefined（不允许猜）。 */
  resolveTarget?(label: string): ChatTarget | undefined;
  /** 目标会话不存在/标记错误时回调（用于给 agent 报错，不发消息）。 */
  onSendError?(record: { sessionKey: string; scope: Scope; peerId: string }, message: string): void;
  /** 表记忆（脑内星图）：有它时记忆标记写进 SQLite，不再写 Markdown。 */
  brain?: { write(kind: 'fact' | 'person' | 'promise' | 'diary', text: string, peerId: string, peerName?: string): string };
  /** 主动轮次标记（自己开口的轮次）。 */
  proactiveTurns?: { take(sessionKey: string): import('./proactive-turns.js').ProactiveTurn | undefined };
  /** 出站记录：写 记忆/记录/<对方>.md。 */
  records?: {
    append(
      target: { scope: 'private' | 'group'; peerId: string },
      text: string,
      ok?: boolean,
    ): Promise<void>;
  };
  /** 主动轮次真的发出去了（用于每日上限计数）。 */
  onProactiveSent?: (sessionKey: string) => void;
  send(scope: Scope, peerId: string, text: string): Promise<void>;
}

/** 原始 session/event 形状（宿主只保证 type + data）。 */
interface RawSessionEvent {
  type: string;
  data?: Record<string, unknown>;
}

/** 从 assistant 消息里取文本。 */
function extractAssistantText(data: Record<string, unknown> | undefined): string {
  const message = data?.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
  if (!message?.content || !Array.isArray(message.content)) return '';
  const parts: string[] = [];
  for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text) parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/** 本轮异常结束的错误摘要。 */
function extractTurnError(data: Record<string, unknown> | undefined): string | undefined {
  const reason = data?.reason as
    | { kind?: string; error?: { code?: string; message?: string }; failure?: { code?: string; message?: string }; code?: string; message?: string }
    | undefined;
  if (!reason || reason.kind !== 'error') return undefined;
  const detail = reason.error ?? reason.failure;
  const code = detail?.code ?? reason.code ?? 'UNKNOWN';
  const message = detail?.message ?? reason.message ?? 'unknown error';
  return `${code}: ${message}`;
}

/**
 * 创建出站处理器，注册到 `ctx.on('session/event', handler)`。
 */
export function createOutboundHandler(deps: OutboundDeps) {
  const { config, logger, bridge, send } = deps;

  return (session: { id: string }, raw: unknown): void => {
    const event = raw as RawSessionEvent | undefined;
    if (!event || typeof event.type !== 'string') return;
    const record = bridge.findBySessionId(session.id);
    if (!record) return;

    if (event.type === 'assistant/message') {
      const rawText = extractAssistantText(event.data);
      if (!rawText) return;
      void (async () => {
        // 主动轮次标记：这一轮是它自己开口，只消费一次
        const turn = deps.proactiveTurns?.take(record.sessionKey);
        // 先处理记忆标记（[记:]/[人物:]/[承诺:]/[日记:]），再按表情包/语音标记切分
        let text = rawText;
        if (deps.memory) {
          const parsed = parseMemoryMarkers(text);
          if (parsed.writes.length > 0) {
            try {
              if (deps.brain) {
                for (const w of parsed.writes) deps.brain.write(w.kind, w.text, record.peerId);
              } else {
                await deps.memory.apply(parsed.writes, record.peerId);
              }
            } catch {
            }
          }
          text = parsed.text;
        }
        // 出站目标：默认回最近一条入站会话；跨会话必须显式 [target:c2c:<id>]/[target:group:<id>]
        const routed = parseReplyTarget(text);
        if (routed.error) {
          logger.error(`出站目标错误：${routed.error}`);
          deps.onSendError?.(record, routed.error);
          return;
        }
        text = routed.text;
        let outScope = record.scope;
        let outPeerId = record.peerId;
        let replyTo = `${record.scope === 'group' ? 'group' : 'c2c'}:${record.peerId}`;
        if (routed.target) {
          const target = deps.resolveTarget?.(routed.target);
          if (!target) {
            logger.error(`目标会话不存在：${routed.target}（不回退到当前会话）`);
            deps.onSendError?.(record, `目标会话不存在：${routed.target}`);
            return;
          }
          outScope = target.scope;
          outPeerId = target.peerId;
          replyTo = target.label;
        }
        logger.info(`出站 reply_to=${replyTo}`);
        if (!text.trim()) return;
        // 主动轮次里说「沉默」= 这次不开口，不发也不记
        if (turn && isSilence(text)) {
          logger.info(`主动轮次选择沉默，不发送（${record.sessionKey}）`);
          return;
        }
        // 先按 [sticker:名字] / [voice:文本] 切开：文本照常发，标记换成对应媒体
        const stickerDeps = deps.stickers;
        const canSpeak = typeof deps.speak === 'function' && typeof deps.sendVoice === 'function';
        // 始终按标记切分：不支持的类型直接丢弃，绝不把 [sticker:] / [voice:] 原文漏出去
        const parts = splitReply(text, (name) => stickerDeps?.resolve(name, outScope, outPeerId));
        let stickersSent = 0;
        const sentTexts: string[] = [];
        for (const part of parts) {
          try {
            if (part.type === 'qzone_like') {
              if (!deps.qzoneLike) continue;
              const ok = await deps.qzoneLike(part.tid);
              logger.info(ok ? `已点赞动态 ${part.tid}` : `点赞失败（${part.tid}）`);
              continue;
            }
            if (part.type === 'qzone_comment') {
              if (!deps.qzoneComment) continue;
              if (!part.text.trim()) continue;
              const ok = await deps.qzoneComment(part.tid, part.text.trim());
              logger.info(ok ? `已评论动态 ${part.tid}` : `评论失败（${part.tid}）`);
              continue;
            }
            if (part.type === 'qzone') {
              if (!deps.sendQzone) continue;
              const posted = await deps.sendQzone(part.text.trim());
              logger.info(posted ? '已发 QQ 空间动态' : '空间动态被跳过（冷却中或失败）');
              continue;
            }
            if (part.type === 'voice') {
              if (!canSpeak || !deps.speak || !deps.sendVoice) continue;
              const audio = await deps.speak(part.text);
              if (!audio) continue;
              await deps.sendVoice(outScope, outPeerId, audio.data, audio.mediaType);
              continue;
            }
            if (part.type === 'image') {
              const resolved = deps.resolveQqdpFile?.(part.path);
              if (!resolved) {
                logger.warn(`图片路径不可用，已丢弃: [img:${part.path}]`);
                continue;
              }
              await deps.sendSticker(outScope, outPeerId, resolved);
              await deps.onImageSent?.(record, resolved, 'image').catch(() => {});
              continue;
            }
            if (part.type === 'sticker') {
              if (!stickerDeps || stickersSent >= stickerDeps.maxPerMessage) continue;
              const path = part.path ?? stickerDeps.resolve(part.name, outScope, outPeerId);
              if (!path) {
                logger.warn(`表情包不可用，已丢弃标记: [sticker:${part.name}]`);
                continue;
              }
              await deps.sendSticker(outScope, outPeerId, path);
              stickersSent += 1;
              await deps.onImageSent?.(record, path, 'sticker').catch(() => {});
              continue;
            }
            const trimmed = part.text.trim();
            if (!trimmed) continue;
            for (const chunk of chunkText(trimmed, config.textChunkLimit)) {
              await send(outScope, outPeerId, chunk);
              sentTexts.push(chunk);
            }
          } catch (error) {
            logger.error(`发送失败: ${error instanceof Error ? error.message : String(error)}`);
            const failed = [sentTexts.join(''), text].join(' ').trim();
            await deps.records?.append({ scope: outScope, peerId: outPeerId }, failed, false);
            return;
          }
        }
        // 出站成功：写进 记忆/记录/<对方>.md
        const visible = sentTexts.join('').trim();
        if (visible) {
          await deps.records?.append({ scope: outScope, peerId: outPeerId }, visible, true);
          if (turn) deps.onProactiveSent?.(record.sessionKey);
        }
      })();
      return;
    }

    if (event.type === 'turn/end') {
      const failure = extractTurnError(event.data);
      if (failure) {
        logger.warn(`本轮异常结束: ${failure}`);
        if (/CONTEXT_WINDOW_EXCEEDED|context.*(length|window)|max.*token/i.test(failure)) {
          // 上下文超限：清掉这个会话的 agent，下一条消息用新上下文 + 滚动摘要
          void deps.bridge.remove(record.sessionKey).catch((e: unknown) => {
            logger.warn(`清理超限会话失败: ${e instanceof Error ? e.message : String(e)}`);
          });
          void send(record.scope, record.peerId, '上下文超了，我把这段 QQ 会话清掉了；你再说一遍，我接着聊。').catch(() => {});
          return;
        }
        void send(record.scope, record.peerId, `⚠️ 这轮出错了：${failure}`).catch(() => {});
      }
    }

  };
}

