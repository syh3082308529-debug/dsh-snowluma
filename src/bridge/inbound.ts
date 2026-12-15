/**
 * 入站：OneBot 消息事件 → 访问控制 → 命令 / 群上下文 → 投给 DSH agent。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { SnowLumaConfig } from '../config.js';
import type { PluginLogger } from '../logger.js';
import { parseMessage } from '../onebot/segments.js';
import { avatarTargets, avatarUrl, avatarUrlFallback, detectAvatarIntent } from './avatar.js';
import type { IncomingMessageEvent } from '../onebot/types.js';
import { parseCommand, renderHelp, renderStatus, renderQzoneList } from './commands.js';
import { renderListing } from './files.js';
import type { Deduper } from './dedupe.js';
import { GroupHistory, renderHistory } from './history.js';
import { checkAccess } from './gate.js';
import type { KeyQueue } from './queue.js';
import type { Scope } from './keys.js';
import type { SessionBridge } from './sessions.js';
import type { ChimeInGate } from './proactive.js';
import { CrossChatLog, renderGroupContext, renderPrivateContext } from './crosslog.js';
import { LabelTracker, sourceLabel } from './routing.js';
import { timeHintFor } from '../clock.js';

/** 同一会话最近一次写过的来源标签；换人/换会话才重写。 */
const labelTracker = new LabelTracker();

/** 依赖注入：便于测试时替换发送器/会话桥。 */
export interface InboundDeps {
  config: SnowLumaConfig;
  logger: Required<PluginLogger>;
  bridge: SessionBridge;
  queue: KeyQueue;
  history: GroupHistory;
  dedupe: Deduper;
  /** 群聊主动接话策略。 */
  proactive: ChimeInGate;
  /** 私聊/群聊互相可见的近期消息时间线。 */
  cross: CrossChatLog;
  /** 把 QQ 图片变成模型可用的图片附件；不可用时返回 undefined。 */
  attachImage?(
    source: string,
    meta?: { kind?: string; scope?: string; peerId?: string; senderId?: string },
  ): Promise<{ ref: unknown; cached?: string; caption?: string } | undefined>;
  /** 这一轮识别完，把缓存的图删掉（只留 index.jsonl 元信息）。 */
  sweepImages?(paths: string[]): Promise<void>;
  /** 把语音转成文字（QQ 语音消息用）。 */
  transcribeVoice?(voice: { file?: string; url?: string }): Promise<string | undefined>;
  /** 读 qqdp 里的文本文件（路径限制在 qqdp 内）。 */
  readQqdpFile?(rel: string): Promise<string | undefined>;
  /** 列 qqdp 里的目录。 */
  listQqdp?(rel: string): Promise<Array<{ name: string; dir: boolean; size: number }> | undefined>;
  /** 把图片存成表情包，返回表情包名字。 */
  grabImage?(source: string, chatKey: string): Promise<string | undefined>;
  /** 取群名（带缓存，取不到返回 undefined）。 */
  groupName?(peerId: string): Promise<string | undefined>;
  /** 读 QQ 空间动态（/qz 命令用）。 */
  qzoneList?(): Promise<Array<{ tid?: string; content?: string; time?: number; comment_num?: number }>>;
  /** 手机操作（/手机 命令用）。 */
  phoneCommand?(args: string, scope: Scope, peerId: string): Promise<string>;
  /** 私聊里直接用自然语言下手机指令；不命中返回 undefined。 */
  phoneIntent?(text: string, scope: Scope, peerId: string): Promise<string | undefined>;
  /** 绑定平台账号（/绑定 命令用）。 */
  bindAccount?(args: string): Promise<string>;
  /** 向 QQ 发一条纯文本。 */
  send(scope: Scope, peerId: string, text: string): Promise<void>;
  /** 每轮入站文本回调（滚动摘要用）。 */
  onTurn?(input: { scope: Scope; peerId: string; senderId: string; senderName: string; role: 'user' | 'assistant'; text: string }): void;
  /** 收到消息时登记会话（写 session 节点 + member_of 边 + 目标登记表）。 */
  onChatSeen?(input: { scope: Scope; peerId: string; senderId: string; senderName: string; groupName?: string; label: string }): void;
  /** 当前登录的机器人 QQ 号。 */
  selfId(): number | undefined;
}

/** 取发送者展示名。 */
function senderName(event: IncomingMessageEvent): string {
  const sender = event.sender;
  return sender?.card || sender?.nickname || String(event.user_id);
}

/** 把消息拼成给模型看的正文。 */
function buildPromptText(
  scope: Scope,
  sender: string,
  senderId: string,
  parsed: { text: string; images: string[] },
  historyText: string,
  includeImageLinks: boolean,
): string {
  const body = scope === 'group' ? `[${sender} (${senderId})] ${parsed.text}` : parsed.text;
  const withImages = includeImageLinks && parsed.images.length > 0
    ? `${body}\n[图片链接]\n${parsed.images.map((url) => `- ${url}`).join('\n')}`
    : body;
  return historyText ? `${historyText}${withImages}` : withImages;
}

/** 处理一条消息事件。 */
export async function handleInboundEvent(event: IncomingMessageEvent, deps: InboundDeps): Promise<void> {
  const { config, logger, bridge, queue, history, dedupe } = deps;
  const selfId = event.self_id ?? deps.selfId();

  if (selfId !== undefined && event.user_id === selfId) return;

  const scope: Scope = event.message_type === 'group' ? 'group' : 'private';
  const peerId = String(scope === 'group' ? (event as { group_id: number }).group_id : event.user_id);
  const senderId = String(event.user_id);
  const messageId = String(event.message_id);

  if (dedupe.check(`${selfId ?? 'x'}:${messageId}`)) {
    logger.debug(`重复消息已忽略: ${messageId}`);
    return;
  }

  const access = checkAccess(config, scope, peerId);
  if (!access.allowed) {
    logger.debug(`拒绝访问: ${scope}:${peerId} (${access.reason ?? 'unknown'})`);
    return;
  }

  const parsed = parseMessage(event.message, selfId);
  if (deps.transcribeVoice && parsed.voices.length > 0) {
    const transcripts: string[] = [];
    for (const voice of parsed.voices.slice(0, 2)) {
      const transcript = await deps.transcribeVoice(voice).catch(() => undefined);
      if (transcript) transcripts.push(transcript);
    }
    if (transcripts.length > 0) {
      parsed.text = parsed.text.replace(/\[语音\]/g, `[语音转写] ${transcripts.join(' / ')}`);
    }
  } else if (deps.transcribeVoice && parsed.text.includes('[语音]')) {
    await deps.transcribeVoice({}).catch(() => undefined);
  }
  const key = bridge.keyOf(selfId, scope, peerId);
  const name = senderName(event);

  // 跨会话时间线：所有通过访问控制的消息都记一份，供另一侧引用
  if (config.crossChatEnabled && parsed.text) {
    deps.cross.record({ scope, peerId, senderId, senderName: name, text: parsed.text, time: Date.now() });
  }

  // 抓图当表情包（无论这条消息最终回不回，都存下来备用）
  const grabbed: string[] = [];
  if (config.grabEnabled && deps.grabImage && parsed.images.length > 0) {
    for (const source of parsed.images.slice(0, Math.max(1, config.visionMaxImages))) {
      try {
        const stickerName = await deps.grabImage(source, `${scope}:${peerId}`);
        if (stickerName) grabbed.push(stickerName);
      } catch (error) {
        logger.warn(`抓图失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const isGroup = scope === 'group';
  const mentioned = parsed.mentionedSelf;
  const forced = !isGroup || !config.requireMention || mentioned;
  let proactive = false;

  // 群聊没被 @：先攒上下文；若开了主动接话且这次抽中，就当作一次正常投递
  if (isGroup && !forced) {
    if (parsed.text) history.push(key, { senderId, senderName: name, text: parsed.text, time: event.time });
    if (!config.proactiveEnabled || !deps.proactive.allow(key, parsed.text, parsed.images.length)) return;
    proactive = true;
  }

  if (!parsed.text && parsed.images.length === 0) {
    if (isGroup && mentioned) await deps.send(scope, peerId, '在，直接说事就好。');
    return;
  }

  // 命令（不进入模型，不污染上下文）；主动接话时不响应命令
  if (!proactive) {
    const command = parseCommand(parsed.text, config.commandPrefix, config.commandsEnabled);
    if (command) {
      await handleCommand(command, { ...deps, key, scope, peerId });
      return;
    }
  }

  // 私聊里主人可以直接说「打开抖音 / 截个图」，不经过模型
  if (!proactive && !isGroup && deps.phoneIntent) {
    const reply = await deps.phoneIntent(parsed.text, scope, peerId);
    if (reply !== undefined) {
      await deps.send(scope, peerId, reply);
      return;
    }
  }

  const historyText = isGroup ? renderHistory(history.take(key)) : '';
  const groupName = isGroup ? await deps.groupName?.(peerId) : undefined;
  const label = sourceLabel({ scope, peerId, senderName: name, groupName });
  const labelLine = labelTracker.line(key, label);
  const timeHint = parsed.text ? timeHintFor(parsed.text) : '';
  const timeLine = timeHint ? `${timeHint}\n` : '';
  deps.onChatSeen?.({ scope, peerId, senderId, senderName: name, groupName, label });
  const groupLine = isGroup ? `[你正在群「${groupName ?? peerId}」里]\n` : '';
  const crossText = config.crossChatEnabled
    ? isGroup
      ? renderPrivateContext(deps.cross.privateFor(senderId), config.crossChatLimit)
      : renderGroupContext(deps.cross.groupsFor(peerId, Date.now(), config.crossChatLimit))
    : '';
  const visionReady = config.visionEnabled && typeof deps.attachImage === 'function' && parsed.images.length > 0;
  const grabNote = grabbed.length > 0
    ? `\n[这几张图已存成表情包：${grabbed.join('、')}；想发就写 [sticker:名字]，或直接 [sticker:last]]`
    : '';
  try { deps.onTurn?.({ scope, peerId, senderId, senderName: name, role: 'user', text: parsed.text }); } catch {}
  const body = `${labelLine}${timeLine}${buildPromptText(scope, name, senderId, parsed, `${groupLine}${crossText}${historyText}`, !visionReady)}${grabNote}`;
  if (proactive) logger.info(`群聊主动接话: ${key}`);

  const result = queue.enqueue(key, async () => {
    const record = await bridge.getOrCreate({ selfId, scope, peerId, senderId });
    bridge.touch(key);
    const imageBlocks: unknown[] = [];
    const cachedImages: string[] = [];
    const imageCaptions: string[] = [];
    const imageMeta = { scope, peerId, senderId };
    if (visionReady && deps.attachImage) {
      for (const source of parsed.images.slice(0, Math.max(0, config.visionMaxImages))) {
        try {
          const attached = await deps.attachImage(source, { ...imageMeta, kind: 'message' });
          if (attached?.ref) {
            imageBlocks.push({ type: 'image', attachment: attached.ref });
            if (attached.cached) cachedImages.push(attached.cached);
            if (attached.caption) imageCaptions.push(attached.caption);
          }
        } catch (error) {
          logger.warn(`图片处理失败（${source.slice(0, 60)}）: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // 聊到头像/长相时，把他的（和被 @ 的人的）QQ 头像附上，让她真的能看
    const avatarNotes: string[] = [];
    if (config.avatarEnabled && deps.attachImage && detectAvatarIntent(parsed.text)) {
      for (const uin of avatarTargets(senderId, parsed.mentionIds, Math.max(1, config.visionMaxImages))) {
        try {
          let attached = await deps.attachImage(avatarUrl(uin, config.avatarSize), { ...imageMeta, kind: 'avatar' });
          if (!attached) {
            attached = await deps.attachImage(avatarUrlFallback(uin, config.avatarSize), { ...imageMeta, kind: 'avatar' });
          }
          if (attached?.ref) {
            imageBlocks.push({ type: 'image', attachment: attached.ref });
            if (attached.cached) cachedImages.push(attached.cached);
            if (attached.caption) imageCaptions.push(attached.caption);
            avatarNotes.push(uin);
          }
        } catch (error) {
          logger.warn(`头像获取失败（${uin}）: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // 消息里点名了 qqdp 里的文件时，直接读出来附在正文里（她没有文件工具也能看）
    let fileNote = '';
    if (config.fileReadEnabled && deps.readQqdpFile) {
      const found = [
        ...(parsed.text.match(/[^\s，。！？、:：]+\.(?:md|txt|json|jsonl|log|csv|py|js|ts|yml|yaml|xml)/g) ?? []),
        ...(parsed.text.match(/(?:日记|记忆|识图|archive)\/[\w\u4e00-\u9fa5.\/-]+/g) ?? []),
      ];
      for (const candidate of [...new Set(found)].slice(0, 2)) {
        const content = await deps.readQqdpFile(candidate);
        if (content) {
          fileNote += `\n【文件 ${candidate} 的内容】\n${content.slice(0, Math.max(200, config.fileReadMaxChars))}`;
        }
      }
    }

    // 没成功带上图时退回文字链接，至少让有 web 工具的模型能自己去取
    let finalBody = body;
    if (imageCaptions.length > 0) {
      finalBody = `${finalBody}\n${imageCaptions.map((caption, index) => `【图片${imageCaptions.length > 1 ? index + 1 : ''}内容】${caption}`).join('\n')}`;
    }
    if (fileNote) finalBody = `${finalBody}\n${fileNote}`;
    if (avatarNotes.length > 0) {
      finalBody = `${finalBody}\n[顺带附了这些人的 QQ 头像图片：${avatarNotes.join('、')}]`;
    }
    if (parsed.images.length > 0 && imageBlocks.length === 0) {
      finalBody = `${body}\n[图片链接]\n${parsed.images.map((url) => `- ${url}`).join('\n')}`;
      logger.info(`本消息有 ${parsed.images.length} 张图但没有成功附带，已退回文字链接`);
    }
    const message = createUserMessage({
      content: [{ type: 'text', text: finalBody }, ...imageBlocks] as never,
      source: { kind: 'user' },
    });
    logger.info(`→ 投递: ${key}「${finalBody.slice(0, 80).replace(/\n/g, ' ')}」${imageBlocks.length > 0 ? ` (+${imageBlocks.length} 张图)` : ''}`);
    record.agent.followup(message);
    await waitForIdle(record.agent, config.processingTimeoutMs, logger, key);
    // 识别完就删图：缓存文件删掉，index.jsonl 里留一条「谁在何时发过图」的元信息
    if (cachedImages.length > 0 && deps.sweepImages) {
      await deps.sweepImages(cachedImages).catch(() => undefined);
    }
  });

  if (result === 'overflow') {
    logger.warn(`队列已满，丢弃消息: ${key}`);
    await deps.send(scope, peerId, '消息来得太快了，等我答完这条再说。');
  }
}

type CommandDeps = InboundDeps & { key: string; scope: Scope; peerId: string };

/** 只依赖 agent 的最小结构，便于测试替身。 */
interface IdleAgent {
  whenIdle(): Promise<void>;
  cancel(cause: { kind: string }): void;
}

/** 等本轮收敛；超时则打断，避免一条消息永久占住会话队列。 */
async function waitForIdle(
  agent: IdleAgent,
  timeoutMs: number,
  logger: Required<PluginLogger>,
  key: string,
): Promise<void> {
  const idle = agent.whenIdle().catch((error: unknown) => {
    logger.warn(`whenIdle 异常: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (!(timeoutMs > 0)) {
    await idle;
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      logger.warn(`处理超时（${Math.round(timeoutMs / 1000)}s），打断本轮: ${key}`);
      try {
        agent.cancel({ kind: 'user' });
      } catch {
        /* 已经在收尾时忽略 */
      }
      resolve();
    }, timeoutMs);
    timer.unref?.();
  });

  await Promise.race([idle, timeout]);
  if (timer) clearTimeout(timer);
}

/** 执行 QQ 侧命令。 */
async function handleCommand(
  command: { name: string; args: string },
  deps: CommandDeps,
): Promise<void> {
  const { key, scope, peerId, bridge, logger } = deps;
  switch (command.name) {
    case 'help':
      await deps.send(scope, peerId, renderHelp(deps.config.commandPrefix));
      return;
    case 'new':
      await bridge.remove(key);
      await deps.send(scope, peerId, '已开新会话，之前的上下文不再带入。');
      return;
    case 'status':
      await deps.send(scope, peerId, renderStatus(bridge.status(key)));
      return;
    case 'stop': {
      const stopped = bridge.stop(key);
      await deps.send(scope, peerId, stopped ? '已打断当前回答。' : '当前没有正在进行的回答。');
      return;
    }
    case 'compact': {
      const result = await bridge.compact(key);
      await deps.send(
        scope,
        peerId,
        result.ok ? result.message ?? '上下文已压缩。' : `压缩没成功：${result.message ?? '未知原因'}`,
      );
      return;
    }
    case 'bind': {
      if (!deps.bindAccount) {
        await deps.send(scope, peerId, '没开记忆功能，绑定不可用。');
        return;
      }
      await deps.send(scope, peerId, await deps.bindAccount(command.args));
      return;
    }
    case 'phone': {
      if (!deps.phoneCommand) {
        await deps.send(scope, peerId, '手机桥没开。');
        return;
      }
      await deps.send(scope, peerId, await deps.phoneCommand(command.args, scope, peerId));
      return;
    }
    case 'qzone': {      if (!deps.qzoneList) {
        await deps.send(scope, peerId, '这个实例没有开启空间功能。');
        return;
      }
      try {
        const items = await deps.qzoneList();
        await deps.send(scope, peerId, renderQzoneList(items));
      } catch (error) {
        logger.warn(`读取空间动态失败: ${error instanceof Error ? error.message : String(error)}`);
        await deps.send(scope, peerId, '空间动态读取失败，稍后再试。');
      }
      return;
    }
    case 'ls': {
      if (!deps.listQqdp) {
        await deps.send(scope, peerId, '这个实例没有开启文件读取功能。');
        return;
      }
      const rel = command.args.trim();
      const entries = await deps.listQqdp(rel);
      await deps.send(scope, peerId, entries ? renderListing(rel, entries) : `找不到目录：${rel || 'qqdp'}`);
      return;
    }
    case 'cat': {
      if (!deps.readQqdpFile) {
        await deps.send(scope, peerId, '这个实例没有开启文件读取功能。');
        return;
      }
      const rel = command.args.trim();
      if (!rel) {
        await deps.send(scope, peerId, '用法：/cat 记忆/facts.md');
        return;
      }
      const content = await deps.readQqdpFile(rel);
      await deps.send(scope, peerId, content ? `【${rel}】\n${content.slice(0, 2000)}` : `读不到：${rel}`);
      return;
    }
    default:
      logger.debug(`未识别的命令: ${command.name}`);
  }
}


