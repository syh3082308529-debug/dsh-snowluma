/**
 * dsh-snowluma — 把个人 QQ 接入 DeepSeek Harness 的通道插件。
 *
 * 链路：
 *   QQ 客户端（本机登录）──SnowLuma（hook + OneBot v11）──> 本插件 ──> DSH Agent ──> DeepSeek
 *
 * 插件本身不含任何 QQ 协议实现：鉴权、登录、收发消息都由 SnowLuma 负责，
 * 这里只是 OneBot v11 的一个客户端（或反向 WS 服务端）+ DSH 会话桥。
 */
import type { Context } from '@deepseek-ai/cordis';
import { ConfigSchema, type SnowLumaConfig } from './config.js';
import { createLogger } from './logger.js';
import { createServer as createHttpServer } from 'node:http';
import { OneBotTransport } from './onebot/transport.js';
import { isIncomingMessageEvent } from './onebot/types.js';
import { Deduper } from './bridge/dedupe.js';
import { GroupHistory } from './bridge/history.js';
import { KeyQueue } from './bridge/queue.js';
import { SessionBridge } from './bridge/sessions.js';
import { handleInboundEvent } from './bridge/inbound.js';
import { clockInfo, clockLine } from './clock.js';
import { TargetRegistry } from './bridge/routing.js';
import { createOutboundHandler } from './bridge/outbound.js';
import { ChimeInGate } from './bridge/proactive.js';
import { CrossChatLog } from './bridge/crosslog.js';
import {
  parseOutreachReply,
  renderTargets,
  inQuietHours,
  nextDelay,
  type OutreachTarget,
  type OutreachDecision,
} from './bridge/outreach.js';
import { createUserMessage, BlockAssembler } from '@deepseek-ai/dsh-llm';
import { sniffImageMediaType, decodeBase64Uri, isHttpUrl } from './bridge/images.js';
import { StickerLibrary } from './bridge/stickers.js';
import { sweepFile, type ForgetConfig } from './bridge/forget.js';
import { CostLedger, ESTIMATED_VISION_TOKENS } from './bridge/cost.js';
import { DoubaoLimiter, looksBlocked, pickReply } from './bridge/doubao-limiter.js';
import { GrabStore } from './bridge/grab.js';
import { synthesize, type TtsConfig } from './bridge/tts.js';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve as resolvePath, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readTextFile, listDir } from './bridge/files.js';
import { collectNewComments, parseCommentReply, trimSeen, type QzoneReplyState } from './bridge/qzone-reply.js';
import { PersonaMemory } from './bridge/memory.js';
import { Brain } from './bridge/brain.js';
import { VisionCache } from './bridge/vision-cache.js';
import { ProactiveTurns } from './bridge/proactive-turns.js';
import { Rollup } from './bridge/rollup.js';
import { listSessions, searchSessions, exportSession } from './bridge/session-archive.js';
import { OutgoingRecords } from './bridge/records.js';
import type { Scope } from './bridge/keys.js';

export const name = 'dsh-snowluma';

/** 依赖 DSH 的 agent 注册表（ctx.agents）。 */
export const inject = ['agents', 'tools'];

export const Config = ConfigSchema;

/** 宽松的 cordis context 视图：只为注册宿主事件，避免把可选服务变成硬依赖。 */
interface LooseContext {
  on(event: string, listener: (...args: any[]) => unknown): unknown;
}

/** access token 允许从环境变量兜底，方便不把密钥写进配置文件。 */
function resolveAccessToken(config: SnowLumaConfig): string {
  return config.accessToken || process.env.SNOWLUMA_ACCESS_TOKEN || process.env.ONEBOT_ACCESS_TOKEN || '';
}

/** 插件入口。任何启动异常都只记日志、不抛出，避免拖垮宿主插件树。 */
export async function apply(ctx: Context, config: SnowLumaConfig): Promise<void> {
  try {
    await mount(ctx, config);
  } catch (error) {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    try {
      (ctx.logger ?? console).error(`[dsh-snowluma] 启动失败，插件本次未启用: ${detail}`);
    } catch {
      console.error(`[dsh-snowluma] 启动失败: ${detail}`);
    }
  }
}

async function mount(ctx: Context, config: SnowLumaConfig): Promise<void> {
  const logger = createLogger(ctx.logger);
  const accessToken = resolveAccessToken(config);

  const transport = new OneBotTransport({
    mode: config.mode,
    url: config.url,
    host: config.host,
    port: config.port,
    path: config.path,
    accessToken,
    reconnectIntervalMs: config.reconnectIntervalMs,
    actionTimeoutMs: config.actionTimeoutMs,
    logger,
  });

  const bridge = new SessionBridge(ctx, config, logger);
  const queue = new KeyQueue(Math.max(1, config.maxQueue));
  const history = new GroupHistory(config.historyLimit);
  const cross = new CrossChatLog(config.crossChatCapacity, config.crossChatWindowMs);
  const dedupe = new Deduper();

  /** 宿主的附件仓库（dsh-attachment-local 提供）；缺了就只能看文字。 */
  const attachments = (() => {
    try {
      return ctx.get('attachments' as never) as unknown as
        | { saveImage?(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<unknown> }
        | undefined;
    } catch {
      return undefined;
    }
  })();

  /** 识图缓存：先落盘到 qqdp\识图，识别完这一轮再删（只留元信息）。 */
  const visionCache = config.visionCacheEnabled
    ? new VisionCache(config.visionCacheDir || join(homedir(), 'Desktop', 'qqdp', '识图'))
    : undefined;

  /** 抓图片字节：http URL / 本地路径 / base64:// / OneBot get_image 兜底。 */
  const loadImage = async (source: string): Promise<{ data: Uint8Array; mediaType: string } | undefined> => {
    const limit = config.visionMaxBytes;
    const take = (bytes: Uint8Array) => {
      if (bytes.length === 0 || bytes.length > limit) {
        logger.warn(`图片过大或为空（${bytes.length} bytes），已跳过`);
        return undefined;
      }
      const mediaType = sniffImageMediaType(bytes);
      if (!mediaType) {
        logger.warn('图片格式不认识（仅支持 png/jpeg/gif/webp），已跳过');
        return undefined;
      }
      return { data: bytes, mediaType };
    };
    const fromUrl = async (url: string) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    };

    try {
      if (isHttpUrl(source)) return take(await fromUrl(source));
      const inline = decodeBase64Uri(source);
      if (inline) return take(inline);
      if (existsSync(source)) return take(new Uint8Array(await readFile(source)));

      // 最后让 OneBot 帮忙把 file 换成可读地址 / 本地路径
      const info = await transport.call<{ file?: string }>('get_image', { file: source }).catch(() => undefined);
      const file = info?.file;
      if (!file) return undefined;
      const decoded = decodeBase64Uri(file);
      if (decoded) return take(decoded);
      if (isHttpUrl(file)) return take(await fromUrl(file));
      if (existsSync(file)) return take(new Uint8Array(await readFile(file)));
    } catch (error) {
      logger.warn(`图片下载失败（${source.slice(0, 60)}）: ${error instanceof Error ? error.message : String(error)}`);
    }
    return undefined;
  };

  /** 图 → 文字描述（本地视觉服务；纯文本模型靠它"看图"）。 */
  const describeImage = async (data: Uint8Array, mediaType: string): Promise<string | undefined> => {
    if (!config.captionEnabled) return undefined;
    try {
      const base = (config.captionApiBase || 'http://127.0.0.1:9881').replace(/\/+$/, '');
      const payload = {
        image: `base64://${Buffer.from(data).toString('base64')}`,
        prompt: undefined,
      };
      const response = await fetch(`${base}/see`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) return undefined;
      const json = (await response.json()) as { text?: string };
      const text = (json.text ?? '').trim();
      return text ? text.slice(0, Math.max(40, config.captionMaxChars)) : undefined;
    } catch (error) {
      logger.debug(`识图服务不可用: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  const ocrBase = process.env.OCR_API_BASE ?? 'http://127.0.0.1:9882';
  /** OCR：读屏幕文字（本地 rapidocr 服务 9882）。 */
  const describeOcr = async (filePath: string): Promise<string | undefined> => {
    try {
      const bytes = await readFile(filePath);
      const res = await fetch(`${ocrBase}/ocr`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ image: `base64://${Buffer.from(bytes).toString('base64')}` }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) return undefined;
      const json = (await res.json()) as { text?: string };
      const text = (json.text ?? '').trim();
      return text ? text.slice(0, 1500) : undefined;
    } catch {
      return undefined;
    }
  };
  /** 带短超时的识图：截图场景下 6 秒没响应就放弃，避免拖慢回复。 */
  const describeImageQuick = async (data: Uint8Array, mediaType: string): Promise<string | undefined> => {
    const base = (config.captionApiBase || 'http://127.0.0.1:9881').replace(/\/+$/, '');
    try {
      const response = await fetch(`${base}/see`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ image: `base64://${Buffer.from(data).toString('base64')}` }),
        signal: AbortSignal.timeout(40_000),
      });
      if (!response.ok) return undefined;
      const json = (await response.json()) as { text?: string };
      const text = (json.text ?? '').trim();
      return text ? text.slice(0, 1500) : undefined;
    } catch {
      return undefined;
    }
  };

  /** 给本地图片生成中文描述（识图服务不在就返回 undefined）。 */
  const captionFile = async (filePath: string): Promise<string | undefined> => {
    try {
      const bytes = new Uint8Array(await readFile(filePath));
      const mediaType = sniffImageMediaType(bytes);
      if (!mediaType) return undefined;
      const [ocr, vlm] = await Promise.all([describeOcr(filePath), describeImageQuick(bytes, mediaType)]);
      const parts: string[] = [];
      if (ocr) parts.push(`文字：${ocr}`);
      if (vlm) parts.push(`画面：${vlm}`);
      return parts.length ? parts.join('\n') : undefined;
    } catch {
      return undefined;
    }
  };

  /** 把 QQ 图片存成宿主附件（先缓存到 qqdp\识图），返回引用 + 缓存路径 + 文字描述。 */
  const attachImage = async (
    source: string,
    meta?: { kind?: string; scope?: string; peerId?: string; senderId?: string },
  ): Promise<{ ref: unknown; cached?: string; caption?: string } | undefined> => {
    if (!attachments?.saveImage) return undefined;
    const loaded = await loadImage(source);
    if (!loaded) return undefined;
    const saved = visionCache ? await visionCache.save(loaded.data, loaded.mediaType, { source, ...meta }) : undefined;
    const caption = await describeImage(loaded.data, loaded.mediaType);
    const ref = await attachments.saveImage({ data: loaded.data, mediaType: loaded.mediaType });
    return ref ? { ref, cached: saved?.path, caption } : undefined;
  };

  // 滚动摘要：每个会话一份原文/摘要/归档
  const rollupDir = join(config.memoryDir || join(homedir(), 'Desktop', 'qqdp', '记忆'), '遗忘');
  const rollupDebug = (m: string): void => {
    try { appendFileSync(join(rollupDir, '.rollup-debug.log'), `${new Date().toISOString()} ${m}\n`); } catch {}
  };
  const rollups = new Map<string, Rollup>();
  // 网页/手机 App 通道的 rollup key，摘要后同步一条事实进星图，保证 QQ 侧也能查到
  const webRollupKeys = new Set<string>();
  const rollupFor = (scope: Scope, peerId: string, label?: string): Rollup => {
    const key = bridge.keyOf(transport.selfId, scope, peerId);
    let r = rollups.get(key);
    if (!r) { r = new Rollup(rollupDir, key, label || `${scope}:${peerId}`); rollups.set(key, r); }
    return r;
  };

  // 网页/手机 App 会话 → 回复文本被捕获返回，不发 QQ
  const captureReplies = new Map<string, (text: string) => void>();
  // 手机通道会话 → 回复走控件树发到官方 QQ
  const phoneReplyTargets = new Map<string, string>();
  const phoneSendText = async (name: string, text: string): Promise<void> => {
    const base = config.phoneChatBase || 'http://127.0.0.1:8766';
    const token = (await readFile(join(homedir(), 'Desktop', 'qqdp', 'plugin-state', 'phone-channel-token.txt'), 'utf8').catch(() => '')).trim();
    const res = await fetch(`${base}/sendText`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-phone-token': token },
      body: JSON.stringify({ text, chat: name }),
    });
    const out = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: unknown };
    if (!res.ok || !out.ok) throw new Error(`手机发送失败: ${JSON.stringify(out.error ?? out)}`);
  };

  /** 发一条纯文本到 QQ（同时记进跨会话时间线）。 */
  const send = async (scope: Scope, peerId: string, text: string): Promise<void> => {
    if (!text.trim()) return;
    const capture = captureReplies.get(String(peerId));
    if (capture) {
      capture(text);
      return;
    }
    const phoneName = phoneReplyTargets.get(String(peerId));
    if (phoneName) {
      await phoneSendText(phoneName, text);
      return;
    }
    const id = Number(peerId);
    if (!Number.isFinite(id)) {
      logger.warn(`非法 ${scope} id: ${peerId}`);
      return;
    }
    if (config.crossChatEnabled) {
      cross.record({
        scope,
        peerId,
        senderId: String(transport.selfId ?? ''),
        senderName: '我',
        text,
        time: Date.now(),
        self: true,
      });
    }
    const message = [{ type: 'text', data: { text } }];
    if (scope === 'group') {
      await transport.call('send_group_msg', { group_id: id, message });
    } else {
      await transport.call('send_private_msg', { user_id: id, message });
    }
    try { rollupFor(scope, peerId).append('assistant', text); rollupDebug(`send +assistant ${scope}:${peerId}`); } catch (e) { rollupDebug(`send record error: ${e instanceof Error ? e.message : String(e)}`); }
  };

  /** 表情包：本地文件转 base64 图片段发出去（不依赖 QQ 侧能访问本机路径）。 */
  const sendSticker = async (scope: Scope, peerId: string, filePath: string): Promise<void> => {
    const id = Number(peerId);
    if (!Number.isFinite(id)) return;
    const bytes = new Uint8Array(await readFile(filePath));
    const mediaType = sniffImageMediaType(bytes);
    if (!mediaType) {
      logger.warn(`表情包格式不支持: ${filePath}`);
      return;
    }
    const message = [{ type: 'image', data: { file: `base64://${Buffer.from(bytes).toString('base64')}` } }];
    if (scope === 'group') {
      await transport.call('send_group_msg', { group_id: id, message });
    } else {
      await transport.call('send_private_msg', { user_id: id, message });
    }
    if (config.crossChatEnabled) {
      cross.record({
        scope,
        peerId,
        senderId: String(transport.selfId ?? ''),
        senderName: '我',
        text: '[表情包]',
        time: Date.now(),
        self: true,
      });
    }
  };

  /** 手机操作：走 PC 侧手机桥（adb 执行器）的 HTTP 接口。 */
  const PHONE_OWNER = String(config.phoneOwner ?? '').trim();
  const PHONE_APPS: Record<string, string> = {
    抖音: 'com.ss.android.ugc.aweme',
    微信: 'com.tencent.mm',
    qq: 'com.tencent.mobileqq',
    QQ: 'com.tencent.mobileqq',
    设置: 'com.android.settings',
  };
  const phoneBase = process.env.PHONE_BRIDGE_URL ?? 'http://127.0.0.1:8766';
  const phonePost = async (path: string, body: unknown = {}, timeoutMs = 90000) => {
    const res = await fetch(`${phoneBase}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return (await res.json()) as {
      ok?: boolean;
      data?: {
        png?: string;
        app?: string;
        info?: unknown;
        notifications?: Array<{ pkg: string; title?: string; text?: string }>;
        lines?: Array<{ text: string; box: number[] }>;
        texts?: string[];
        package?: string;
      };
      error?: { code?: string; message?: string };
    };
  };
  const memoryRoot = config.memoryDir || join(homedir(), 'Desktop', 'qqdp', '记忆');
  const platformLogPath = join(memoryRoot, '平台见闻.md');
  const costLedger = new CostLedger({
    enabled: config.costLogEnabled,
    dailyBudget: config.visionBudgetDaily,
    logPath: join(memoryRoot, '..', 'plugin-state', 'cost.log'),
  });
  const doubaoLimiter = await DoubaoLimiter.load({
    dailyCap: config.doubaoDailyCap,
    restrictedCap: config.doubaoRestrictedCap,
    minIntervalMs: config.doubaoMinIntervalMs,
    sameVideoCooldownMs: config.doubaoSameVideoMs,
    statePath: join(memoryRoot, '..', 'plugin-state', 'doubao-limiter.json'),
  });
  const forgetCfg: ForgetConfig = {
    enabled: config.forgetEnabled,
    halfLifeDays: config.forgetHalfLifeDays,
    threshold: config.forgetThreshold,
    maxActive: config.forgetMaxActive,
    archiveDir: join(memoryRoot, '遗忘'),
  };
  const obsSeen = new Set<string>();
  /** 把在微信/抖音看到的东西记进同一份记忆（只读，不发送）。 */
  const appendObservation = async (platform: string, text: string): Promise<void> => {
    const line = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!line) return;
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    try {
      await mkdir(dirname(platformLogPath), { recursive: true });
      await writeFile(platformLogPath, `- ${stamp} [${platform}] ${line}\n`, { flag: 'a' });
    } catch {
      /* 写入失败不影响主流程 */
    }
  };

  let platformWatchTimer: NodeJS.Timeout | null = null;
  let forgetTimer: NodeJS.Timeout | null = null;
  let lastWatchCaption = '';
  let lastWatchAt = 0;
  /** 定时巡看：屏幕停在微信/抖音时截图并记一笔。 */
  const runPlatformWatch = async (): Promise<void> => {
    try {
      const res = await fetch(`${phoneBase}/status`, { signal: AbortSignal.timeout(10_000) });
      const status = (await res.json()) as {
        connected?: boolean;
        device?: { screenOn?: boolean; locked?: boolean };
      };
      if (!status.connected || !status.device?.screenOn || status.device?.locked) return;
      const insp = await phonePost('/inspect');
      const app = String(insp.data?.app ?? '');
      const label = app === 'com.tencent.mm' ? '微信' : app === 'com.ss.android.ugc.aweme' ? '抖音' : '';
      if (!label) return;
      let caption = '';
      const compact = await phonePost('/uiText');
      caption = (compact.data?.lines ?? []).join(' / ');
      if (!/[\u4e00-\u9fff]/.test(caption)) {
        const ocr = await phonePost('/ocrText');
        caption = (ocr.data?.lines ?? []).map((l) => l.text).join(' ');
        await costLedger.record('ocr', 0, '巡看OCR');
      } else {
        await costLedger.record('a11y', 0, '巡看无障碍');
      }
      caption = caption.slice(0, 300);
      if (!caption) return;
      const now = Date.now();
      if (caption === lastWatchCaption && now - lastWatchAt < 30 * 60_000) return;
      lastWatchCaption = caption;
      lastWatchAt = now;
      await appendObservation(label, `自动巡看：${caption}`);
      // 遗忘曲线：弱的行归档到 记忆/遗忘/归档.md，不再占活跃记忆
      try {
        await sweepFile(platformLogPath, Date.now(), forgetCfg);
      } catch {
        /* 遗忘失败忽略 */
      }
    } catch {
      /* 巡看失败忽略 */
    }
  };

  const phoneDescribe = (error?: { code?: string; message?: string }) =>
    `手机操作失败：${error?.message ?? error?.code ?? '未知错误'}`;
  const phoneCommand = async (rawArgs: string, scope: Scope, peerId: string): Promise<string> => {
    if (!PHONE_OWNER || peerId !== PHONE_OWNER) return '手机操作只对主人开放。';
    const [sub = '状态', ...rest] = rawArgs.trim().split(/\s+/).filter(Boolean);
    try {
      switch (sub) {
        case '状态': {
          const res = await fetch(`${phoneBase}/status`, { signal: AbortSignal.timeout(15000) });
          const status = (await res.json()) as {
            connected?: boolean;
            mode?: string;
            device?: { model?: string; sdk?: string; screenOn?: boolean; locked?: boolean; size?: string };
          };
          if (!status.connected) return '手机没连上：检查 adb 或数据线。';
          const d = status.device ?? {};
          return [
            `手机在线（${status.mode ?? 'unknown'}）`,
            `${d.model ?? '?'} · Android ${d.sdk ?? '?'}`,
            `屏幕：${d.screenOn ? '亮' : '熄灭'} / ${d.locked ? '锁屏' : '已解锁'}`,
            d.size ?? '',
          ].join('\n');
        }
        case '截图': {
          const r = await phonePost('/screencap');
          if (!r.ok || !r.data?.png) return phoneDescribe(r.error);
          const dir = join(qqdpRoot, 'docs');
          await mkdir(dir, { recursive: true });
          const name = `手机截图-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.png`;
          const file = join(dir, name);
          await writeFile(file, Buffer.from(r.data.png, 'base64'));
          await sendSticker(scope, peerId, file);
          return `截好了：${name}`;
        }
        case '打开': {
          const key = rest[0] ?? '';
          const pkg = PHONE_APPS[key] ?? (key.includes('.') ? key : '');
          if (!pkg) return `不认识这个应用：${key}（可用：${Object.keys(PHONE_APPS).join('、')}）`;
          const r = await phonePost('/launch', { package: pkg });
          return r.ok ? `打开了 ${key || pkg}` : phoneDescribe(r.error);
        }
        case '返回': {
          const r = await phonePost('/back');
          return r.ok ? '返回了' : phoneDescribe(r.error);
        }
        case '主页': {
          const r = await phonePost('/home');
          return r.ok ? '回桌面了' : phoneDescribe(r.error);
        }
        case '点': {
          const [x, y] = rest.map(Number);
          const r = await phonePost('/tap', { x, y });
          return r.ok ? '点了' : phoneDescribe(r.error);
        }
        case '滑': {
          const [x1, y1, x2, y2] = rest.map(Number);
          const r = await phonePost('/swipe', { x1, y1, x2, y2 });
          return r.ok ? '滑了' : phoneDescribe(r.error);
        }
        case '字': {
          const text = rest.join(' ');
          const r = await phonePost('/text', { text });
          return r.ok ? '输入了' : phoneDescribe(r.error);
        }
        default:
          return '手机命令：状态 / 截图 / 打开 抖音 / 返回 / 主页 / 点 x y / 滑 x1 y1 x2 y2 / 字 英文';
      }
    } catch (error) {
      return `手机操作失败：${error instanceof Error ? error.message : String(error)}`;
    }
  };

  /** 私聊里用自然语言直接下手机指令（不命中就落回正常聊天）。 */
  const phoneIntent = async (text: string, scope: Scope, peerId: string): Promise<string | undefined> => {
    if (!PHONE_OWNER || peerId !== PHONE_OWNER) return undefined;
    const t = text.trim().replace(/[。！!？?，,~～]+$/g, '').trim();
    if (!t || t.length > 40) return undefined;

    const open = /^(?:帮我|给我|麻烦你?)?\s*(?:打开|启动|开一下)\s*([A-Za-z0-9._\u4e00-\u9fa5]+)$/.exec(t);
    if (open) {
      const key = open[1] ?? '';
      if (!key || (!PHONE_APPS[key] && !key.includes('.'))) return undefined;
      return phoneCommand(`打开 ${key}`, scope, peerId);
    }
    if (/^(?:帮我|给我|麻烦你?)?\s*(?:截图|截屏|截个图|截张图|看下屏幕|看看屏幕|看看手机)$/.test(t)) {
      return phoneCommand('截图', scope, peerId);
    }
    if (/^(?:返回|退回去|返回上一页|回退|上一页)$/.test(t)) return phoneCommand('返回', scope, peerId);
    if (/^(?:回桌面|回主页|主页|回到桌面)$/.test(t)) return phoneCommand('主页', scope, peerId);
    const tap = /^(?:点(?:一下)?|点击)\s*(\d{1,4})[\s,，]+(\d{1,4})$/.exec(t);
    if (tap) return phoneCommand(`点 ${tap[1]} ${tap[2]}`, scope, peerId);
    const swipe = /^(?:滑|划|滑动)\s*(\d{1,4})\s+(\d{1,4})\s+(\d{1,4})\s+(\d{1,4})$/.exec(t);
    if (swipe) return phoneCommand(`滑 ${swipe[1]} ${swipe[2]} ${swipe[3]} ${swipe[4]}`, scope, peerId);
    const type = /^(?:输入|打字)\s*(.+)$/.exec(t);
    if (type) return phoneCommand(`字 ${type[1]}`, scope, peerId);
    return undefined;
  };

  /** 绑定平台账号：/绑定 <人名> <平台> <账号> [昵称] */
  const bindAccount = async (args: string): Promise<string> => {
    const [personKey, platform, accountId, ...nickParts] = args.trim().split(/\s+/).filter(Boolean);
    if (!personKey || !platform || !accountId) return '用法：/绑定 <人名> <平台> <账号> [昵称]';
    const dir = config.memoryDir || join(homedir(), 'Desktop', 'qqdp', '记忆');
    const file = join(dir, 'people', 'index.json');
    try {
      const raw = JSON.parse(await readFile(file, 'utf8')) as { people?: Record<string, { name?: string; accounts?: Array<Record<string, unknown>> }> };
      const people = raw.people ?? {};
      const personId = Object.keys(people).find((id) => id === personKey || people[id]?.name === personKey);
      if (!personId) {
        const names = Object.values(people).map((p) => p.name).filter(Boolean);
        return `找不到「${personKey}」这个人。现有：${names.join('、') || '（无）'}`;
      }
      const person = people[personId];
      if (!person) return '找不到这个人。';
      person.accounts = person.accounts ?? [];
      if (person.accounts.some((a) => a.platform === platform && a.id === accountId)) return '这个账号已经绑过了。';
      person.accounts.push({ platform, id: accountId, nick: nickParts.join(' ') || accountId, source: 'manual', confidence: 1.0 });
      await writeFile(file, JSON.stringify(raw, null, 2) + '\n', 'utf8');
      try {
        spawn(process.execPath, [join(qqdpRoot, 'scripts', 'memory-graph.mjs')], { cwd: qqdpRoot, stdio: 'ignore', detached: true }).unref();
      } catch {
        /* 图谱生成失败不影响绑定 */
      }
      return `已绑定：${person.name} 的 ${platform} 账号 ${accountId}${nickParts.length ? '（' + nickParts.join(' ') + '）' : ''}`;
    } catch (error) {
      return `绑定失败：${error instanceof Error ? error.message : String(error)}`;
    }
  };

  /** 表情包库：自带 assets + 用户自定义目录 + 抓图目录。 */
  const stickers = new StickerLibrary();
  const grab = new GrabStore(config.grabDir, { ttlMs: config.grabTtlMs });
  if (config.stickersEnabled) {
    const bundledDir = fileURLToPath(new URL('../assets/stickers', import.meta.url));
    const bundled = stickers.addDir(bundledDir);
    let custom = 0;
    if (config.stickersDir) custom = stickers.addDir(config.stickersDir);
    let grabbed = 0;
    if (config.grabEnabled) {
      grabbed = stickers.addDir(grab.directory);
    }
    logger.info(
      `表情包：自带 ${bundled} 个${custom > 0 ? `，自定义 ${custom} 个` : ''}${grabbed > 0 ? `，抓图 ${grabbed} 个` : ''}`,
    );
  }

  /** 把图片存成表情包（供入站调用）。 */
  const grabImage = async (source: string, chatKey: string): Promise<string | undefined> => {
    if (!config.grabEnabled || !config.stickersEnabled) return undefined;
    const loaded = await loadImage(source);
    if (!loaded) return undefined;
    const saved = await grab.save(chatKey, loaded.data, loaded.mediaType);
    if (!saved) return undefined;
    stickers.addFile(saved.name, saved.path);
    logger.info(`抓到一个表情包: ${saved.name}`);
    return saved.name;
  };

  /** 出站解析表情包名字；`last` = 本会话最近一张图。 */
  const resolveSticker = (stickerName: string, scope: Scope, peerId: string): string | undefined => {
    if (stickerName.trim().toLowerCase() === 'last') {
      return grab.recentPath(`${scope}:${peerId}`) ?? stickers.resolve(stickerName);
    }
    return stickers.resolve(stickerName);
  };

  // ── QQ 空间：读动态 / 点赞 / 评论 ───────────────────────────
  interface QzonePost {
    tid?: string;
    content?: string;
    time?: number;
    comment_num?: number;
  }
  let qzoneCache: { at: number; posts: QzonePost[] } | undefined;

  /** 发一条 QQ 空间动态（说说），带冷却防刷屏。 */
  let lastQzoneAt = 0;
  const sendQzone = async (text: string): Promise<boolean> => {
    const content = text.trim();
    if (!config.qzoneEnabled || !content) return false;
    if (lastQzoneAt > 0 && Date.now() - lastQzoneAt < config.qzoneCooldownMs) {
      logger.info('空间动态还在冷却，跳过');
      return false;
    }
    try {
      await transport.call('send_qzone_msg', { content });
      lastQzoneAt = Date.now();
      qzoneCache = undefined;
      logger.info(`已发空间动态: ${content.slice(0, 60)}`);
      return true;
    } catch (error) {
      logger.warn(`发空间动态失败: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  const qzoneList = async (force = false): Promise<QzonePost[]> => {
    if (!force && qzoneCache && Date.now() - qzoneCache.at < 60_000) return qzoneCache.posts;
    const data = await transport.call<{ msglist?: QzonePost[] }>('get_qzone_msg_list', {});
    const posts = Array.isArray(data?.msglist) ? data.msglist : [];
    qzoneCache = { at: Date.now(), posts };
    return posts;
  };

  /** tid 传 "last" 或空时用最新一条动态。 */
  const resolveQzoneTid = async (tid: string): Promise<string | undefined> => {
    if (tid && tid !== 'last') return tid;
    const posts = await qzoneList();
    return posts[0]?.tid;
  };

  const qzoneLike = async (tid: string): Promise<boolean> => {
    const target = await resolveQzoneTid(tid);
    if (!target) return false;
    try {
      await transport.call('like_qzone', { tid: target });
      return true;
    } catch (error) {
      logger.warn(`点赞失败: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  const qzoneComment = async (tid: string, content: string): Promise<boolean> => {
    const target = await resolveQzoneTid(tid);
    if (!target || !content.trim()) return false;
    try {
      await transport.call('comment_qzone', { tid: target, content: content.trim() });
      qzoneCache = undefined;
      return true;
    } catch (error) {
      logger.warn(`评论失败: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  // ── QQ 空间评论区互动：轮询新评论并让模型回一句 ──────────────
  const replyStatePath = join(homedir(), '.dsh-snowluma', 'qzone-reply-state.json');
  let qzoneSeen: Set<string> | undefined;

  const loadSeen = async (): Promise<Set<string>> => {
    if (qzoneSeen) return qzoneSeen;
    try {
      const raw = await readFile(replyStatePath, 'utf8');
      const parsed = JSON.parse(raw) as QzoneReplyState;
      qzoneSeen = new Set(Array.isArray(parsed.seen) ? parsed.seen : []);
    } catch {
      qzoneSeen = new Set();
    }
    return qzoneSeen;
  };

  const saveSeen = async (): Promise<void> => {
    if (!qzoneSeen) return;
    try {
      await mkdir(dirname(replyStatePath), { recursive: true });
      await writeFile(replyStatePath, JSON.stringify({ seen: trimSeen([...qzoneSeen]) }), 'utf8');
    } catch (error) {
      logger.debug(`保存空间回复状态失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /** 让模型针对一条评论写回复；不想回返回 undefined。 */
  const composeCommentReply = async (postContent: string, commentText: string, who: string): Promise<string | undefined> => {
    if (!llm?.stream) return undefined;
    const persona = config.groupPrompt || config.directPrompt || '你是大肥鱼，女孩子，十来岁的小女孩。';
    const prompt = [
      persona,
      '',
      `你发了一条 QQ 空间说说：「${postContent.slice(0, 120)}」`,
      `${who} 在下面评论：「${commentText.slice(0, 120)}」`,
      '回他一句，20 字以内，口语、别客套；这只是空间评论区，随口接一句就行。',
      '除非完全没法接话，否则都回一句。实在不想回就只回复：沉默',
      '只输出你要回的那句话本身。',
    ].join('\n');
    try {
      const message = createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'plugin', plugin: 'dsh-snowluma' } as never,
      });
      const assembler = new BlockAssembler();
      for await (const chunk of llm.stream({
        ...(hostRoute ? { provider: hostRoute.provider, model: hostRoute.model } : {}),
        messages: [message],
        maxTokens: 120,
        signal: AbortSignal.timeout(60_000),
      })) {
        assembler.push(chunk as never);
      }
      const raw = assembler
        .blocks()
        .filter((block) => block.type === 'text')
        .map((block) => (block as { text?: string }).text ?? '')
        .join('\n');
      const reply = parseCommentReply(raw);
      logger.debug(`空间评论模型输出: ${raw.slice(0, 120)} -> ${reply ?? '沉默'}`);
      return reply;
    } catch (error) {
      logger.warn(`空间评论回复生成失败: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  let qzoneReplyTimer: NodeJS.Timeout | undefined;
  let rollupTimer: NodeJS.Timeout | undefined;

  const runQzoneReplies = async (): Promise<void> => {
    if (!config.qzoneEnabled || !config.qzoneReplyEnabled) return;
    const now = new Date();
    if (inQuietHours(now.getHours(), config.outreachQuietStart, config.outreachQuietEnd)) return;
    try {
      const posts = await qzoneList(true);
      const seen = await loadSeen();
      const selfUin = transport.selfId;
      let replied = 0;
      let changed = false;
      for (const post of posts.slice(0, 5)) {
        if (replied >= config.qzoneReplyMaxPerCycle) break;
        if (!post.tid || !post.comment_num) continue;
        const detail = await transport
          .call<{ comments?: Array<{ comment_id?: string; uin?: number; name?: string; time?: number; content?: string }> }>(
            'get_qzone_msg_detail',
            { tid: post.tid },
          )
          .catch(() => undefined);
        const fresh = collectNewComments(post.tid, detail?.comments, seen, selfUin);
        for (const comment of fresh) {
          if (replied >= config.qzoneReplyMaxPerCycle) break;
          const who = comment.name ?? String(comment.uin ?? '');
          const reply = await composeCommentReply(post.content ?? '', comment.content ?? '', who);
          seen.add(comment.key);
          changed = true;
          if (!reply) continue;
          try {
            // SnowLuma 2.2.0+ 支持楼中楼：comment_id/comment_uin 指向一级父评论
            await transport.call('comment_qzone', {
              tid: post.tid,
              content: reply,
              comment_id: comment.comment_id,
              comment_uin: comment.uin,
            });
            qzoneCache = undefined;
            replied += 1;
            logger.info(`空间评论回复：${who}「${comment.content}」→ ${reply}`);
          } catch (error) {
            logger.warn(`空间评论回复失败: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      if (changed) await saveSeen();
    } catch (error) {
      logger.warn(`轮询空间评论失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // ── 自发消息：按随机间隔自己找好友/群说话 ───────────────────
  interface LlmStreamService {
    stream(options: Record<string, unknown>): AsyncIterable<unknown>;
  }
  const llm = (() => {
    try {
      return ctx.get('llm' as never) as unknown as LlmStreamService | undefined;
    } catch {
      return undefined;
    }
  })();

  const hostRoute = (() => {
    try {
      const service = ctx.get('agentDefaultModel' as never) as unknown as
        | { currentSelection?: () => { provider?: string; model?: string } | undefined }
        | undefined;
      const selection = service?.currentSelection?.();
      return selection?.provider && selection?.model
        ? { provider: selection.provider, model: selection.model }
        : undefined;
    } catch {
      return undefined;
    }
  })();

  let targetCache: { at: number; targets: OutreachTarget[] } | undefined;
  const outreachTargets = async (): Promise<OutreachTarget[]> => {
    if (targetCache && Date.now() - targetCache.at < 10 * 60 * 1000) return targetCache.targets;
    const targets: OutreachTarget[] = [];
    if (config.outreachFriends.length > 0) {
      try {
        const friends = await transport.call<Array<{ user_id: number | string; nickname?: string; remark?: string }>>(
          'get_friend_list',
        );
        for (const friend of friends ?? []) {
          const id = String(friend.user_id);
          if (config.outreachFriends.includes(id)) {
            targets.push({ kind: 'friend', id, label: friend.remark || friend.nickname || id });
          }
        }
      } catch (error) {
        logger.debug(`拉好友列表失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (config.outreachGroups.length > 0) {
      try {
        const groups = await transport.call<Array<{ group_id: number | string; group_name?: string }>>('get_group_list');
        for (const group of groups ?? []) {
          const id = String(group.group_id);
          if (config.outreachGroups.includes(id)) {
            targets.push({ kind: 'group', id, label: group.group_name || id });
          }
        }
      } catch (error) {
        logger.debug(`拉群列表失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    targetCache = { at: Date.now(), targets };
    return targets;
  };

  /** 让模型自己决定要不要说话、找谁、说什么。 */
  const composeOutreach = async (candidates?: OutreachTarget[]): Promise<OutreachDecision | undefined> => {
    if (!llm?.stream) return undefined;
    const targets = candidates ?? (await outreachTargets());
    if (targets.length === 0) return undefined;
    const persona = config.groupPrompt || config.directPrompt || '你是大肥鱼，女孩子，十来岁的小女孩。';
    const prompt = [
      persona,
      '',
      `现在是 ${new Date().toLocaleString('zh-CN')}。`,
      '你可以主动找一个人聊一句，或者在某个群里说一句；也可以选择什么都不说。',
      '可聊对象：',
      renderTargets(targets),
      '',
      '规则：只挑一个对象；一句话，20 字以内，像随手发的日常；不要自我介绍，不要提 AI；别用和上次一样的开场。',
      '不想说话就只回复：沉默',
      '想说话就严格按两行格式回复：',
      '对象: friend:QQ号 或 group:群号',
      '内容: 你要说的话',
    ].join('\n');
    try {
      const message = createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'plugin', plugin: 'dsh-snowluma' } as never,
      });
      const assembler = new BlockAssembler();
      const stream = llm.stream({
        ...(hostRoute ? { provider: hostRoute.provider, model: hostRoute.model } : {}),
        messages: [message],
        maxTokens: 200,
        signal: AbortSignal.timeout(60_000),
      });
      for await (const chunk of stream) assembler.push(chunk as never);
      const text = assembler
        .blocks()
        .filter((block) => block.type === 'text')
        .map((block) => (block as { text?: string }).text ?? '')
        .join('\n');
      return parseOutreachReply(text, targets);
    } catch (error) {
      logger.warn(`自发消息生成失败: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  let outreachTimer: NodeJS.Timeout | undefined;
  let outreachDay = new Date().toDateString();
  let outreachSentToday = 0;
  const outreachLast = new Map<string, number>();
  // 主动问候后对方没回：暂停对该会话的自动问候，直到对方主动发来消息
  const awaitingReply = new Map<string, number>();

  // ── 出站记录 + 主动轮次 ──────────────────────────────────────
  const proactiveTurns = new ProactiveTurns();
  let friendCache: { at: number; list: Array<{ user_id: number | string; nickname?: string; remark?: string }> } | undefined;
  const friendList = async (): Promise<Array<{ user_id: number | string; nickname?: string; remark?: string }>> => {
    if (friendCache && Date.now() - friendCache.at < 10 * 60 * 1000) return friendCache.list;
    const list = (await transport.call<Array<{ user_id: number | string; nickname?: string; remark?: string }>>(
      'get_friend_list',
    ).catch(() => [])) ?? [];
    friendCache = { at: Date.now(), list };
    return list;
  };
  const recordsDir = config.memoryDir ? join(config.memoryDir, '记录') : join(homedir(), 'Desktop', 'qqdp', '记忆', '记录');
  const awaitingFile = join(homedir(), 'Desktop', 'qqdp', 'plugin-state', 'outreach-awaiting.json');
  const saveAwaiting = async (): Promise<void> => {
    try {
      await mkdir(join(homedir(), 'Desktop', 'qqdp', 'plugin-state'), { recursive: true });
      await writeFile(awaitingFile, JSON.stringify(Object.fromEntries(awaitingReply), null, 1), 'utf8');
    } catch {}
  };
  void (async () => {
    try {
      const raw = JSON.parse(await readFile(awaitingFile, 'utf8')) as Record<string, number>;
      for (const [k, v] of Object.entries(raw)) awaitingReply.set(k, Number(v) || Date.now());
      if (Object.keys(raw).length) logger.info(`主动问候待回复会话恢复: ${Object.keys(raw).length} 个`);
    } catch {}
  })();
  const outreachLog = async (message: string): Promise<void> => {
    try {
      await mkdir(recordsDir, { recursive: true });
      await writeFile(join(recordsDir, '主动消息.log'), `${new Date().toISOString()} ${message}\n`, { flag: 'a' });
    } catch {
      /* 调试日志失败不影响主流程 */
    }
  };
  const records = new OutgoingRecords(recordsDir, async (target) => {
      if (target.scope === 'group') {
        const name = await groupNameOf(target.peerId).catch(() => undefined);
        return name ? `群-${name}-${target.peerId}` : `群-${target.peerId}`;
      }
      const friends = await friendList();
      const friend = friends.find((item) => String(item.user_id) === target.peerId);
      const name = friend?.remark || friend?.nickname;
      return name ? `${name}-${target.peerId}` : `私聊-${target.peerId}`;
  });

  /** 等一轮结束；超时就打断，避免主动会话卡死。 */
  const waitAgentIdle = async (agent: { whenIdle(): Promise<void>; cancel(options: { kind: string }): void }, timeoutMs: number, key: string): Promise<void> => {
    const idle = agent.whenIdle().catch(() => undefined);
    if (!(timeoutMs > 0)) {
      await idle;
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        logger.warn(`主动会话超时（${Math.round(timeoutMs / 1000)}s），打断: ${key}`);
        try {
          agent.cancel({ kind: 'user' });
        } catch {
          /* ignore */
        }
        resolve();
      }, timeoutMs);
      timer.unref?.();
    });
    await Promise.race([idle, timeout]);
    if (timer) clearTimeout(timer);
  };

  /** 让模型只在候选对象里挑一个（不说话就返回 undefined）。 */
  const pickOutreachTarget = async (targets: OutreachTarget[]): Promise<OutreachTarget | undefined> => {
    const prompt = [
      '你是大肥鱼。现在没人叫你，你可以自己挑一个人说句话，也可以什么都不做。',
      '可选对象：',
      renderTargets(targets),
      '只回一行：friend:QQ号 或 group:群号；不想说话就只回：沉默',
    ].join('\n');
    const raw = await askModel(prompt, 400);
    const match = /(friend|group)\s*[:：]\s*(\d+)/i.exec(raw);
    await outreachLog(`pick raw=${JSON.stringify(raw.slice(0, 80))} match=${match ? match[0] : 'none'} targets=${targets.length}`);
    if (!match) {
      // 模型没给结果时退回随机选一个，保证主动消息链路可用（日志里会标明）
      const fallback = targets[Math.floor(Math.random() * targets.length)]!;
      await outreachLog(`fallback random ${fallback.kind}:${fallback.id}`);
      return fallback;
    }
    const kind = match[1]!.toLowerCase() as 'friend' | 'group';
    const id = match[2]!;
    return targets.find((target) => target.kind === kind && target.id === id);
  };

  const outreachDelayForQuietEnd = (): number => {
    const now = new Date();
    const end = new Date(now);
    end.setHours(config.outreachQuietEnd, Math.floor(Math.random() * 30), 0, 0);
    if (end.getTime() <= now.getTime()) end.setDate(end.getDate() + 1);
    return end.getTime() - now.getTime();
  };

  const scheduleOutreach = (delay?: number): void => {
    if (!config.outreachEnabled) return;
    if (outreachTimer) clearTimeout(outreachTimer);
    const wait = delay ?? nextDelay(config.outreachMinIntervalMs, config.outreachMaxIntervalMs);
    outreachTimer = setTimeout(() => {
      void runOutreach();
    }, wait);
    outreachTimer.unref?.();
  };

  const runOutreach = async (): Promise<void> => {
    try {
      const now = new Date();
      const day = now.toDateString();
      if (day !== outreachDay) {
        outreachDay = day;
        outreachSentToday = 0;
      }
      await outreachLog(`tick hour=${now.getHours()} sentToday=${outreachSentToday}/${config.outreachDailyCap}`);
      if (inQuietHours(now.getHours(), config.outreachQuietStart, config.outreachQuietEnd)) {
        await outreachLog('skip: quiet hours');
        scheduleOutreach(outreachDelayForQuietEnd());
        return;
      }
      if (outreachSentToday >= config.outreachDailyCap) {
        await outreachLog('skip: daily cap');
        scheduleOutreach();
        return;
      }
      // 方案 A：走该对象已有的会话，让它成为一次真实 assistant 回复
      if (config.outreachViaSession) {
        const targets = await outreachTargets();
        const eligible = targets.filter((t) => !awaitingReply.has(`${t.kind}:${t.id}`));
        if (eligible.length === 0) {
          await outreachLog(`skip: all ${targets.length} targets awaiting reply`);
          scheduleOutreach();
          return;
        }
        const picked = await pickOutreachTarget(eligible);
        if (!picked) {
          await outreachLog('skip: model chose silence');
          scheduleOutreach();
          return;
        }
        const targetKey = `${picked.kind}:${picked.id}`;
        if (Date.now() - (outreachLast.get(targetKey) ?? 0) < config.outreachTargetCooldownMs) {
          await outreachLog(`skip: cooldown ${targetKey}`);
          scheduleOutreach();
          return;
        }
        await outreachLog(`wake ${targetKey}`);
        const scope = picked.kind === 'group' ? 'group' : 'private';
        const record = await bridge.getOrCreate({
          selfId: transport.selfId ? Number(transport.selfId) : undefined,
          scope,
          peerId: picked.id,
          senderId: picked.id,
        });
        const note =
          '[系统] 现在没人叫你。你可以主动跟对方说一句，这句话会真的发出去；' +
          '想发就直接输出那句短句（自然、随口说一句），实在不想说才输出：沉默';
        proactiveTurns.mark(record.sessionKey, { scope, peerId: picked.id, note, startedAt: Date.now() });
        record.agent.followup(
          createUserMessage({
            content: [{ type: 'text', text: note }],
            source: { kind: 'user' },
          }),
        );
        await waitAgentIdle(record.agent, config.processingTimeoutMs, record.sessionKey);
        proactiveTurns.clear(record.sessionKey);
        outreachLast.set(targetKey, Date.now());
        awaitingReply.set(targetKey, Date.now());
        void saveAwaiting();
        logger.info(`主动消息（会话）：${targetKey} 已唤醒（等对方回复，暂不重复打扰）`);
        return;
      }
      const filteredTargets = (await outreachTargets()).filter((t) => !awaitingReply.has(`${t.kind}:${t.id}`));
      if (filteredTargets.length === 0) {
        await outreachLog('skip: all targets awaiting reply');
        scheduleOutreach();
        return;
      }
      const decision = await composeOutreach(filteredTargets);
      if (!decision) {
        scheduleOutreach();
        return;
      }
      const key = `${decision.target.kind}:${decision.target.id}`;
      const last = outreachLast.get(key) ?? 0;
      if (Date.now() - last < config.outreachTargetCooldownMs) {
        scheduleOutreach();
        return;
      }
      await send(decision.target.kind === 'group' ? 'group' : 'private', decision.target.id, decision.message);
      outreachLast.set(key, Date.now());
      awaitingReply.set(key, Date.now());
      void saveAwaiting();
      outreachSentToday += 1;
      logger.info(
        `自发消息：${decision.target.kind}:${decision.target.id}（${decision.target.label}）→ ${decision.message}`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      logger.warn(`自发消息失败: ${detail}`);
      await outreachLog(`error: ${detail}`);
    } finally {
      scheduleOutreach();
    }
  };

  // ── 每日日记：把当天聊天整理成一段日记写进 qqdp\日记 ──────────
  let diaryTimer: NodeJS.Timeout | undefined;
  let diaryRunning = false;

  const askModel = async (prompt: string, maxTokens: number): Promise<string> => {
    if (!llm?.stream) return '';
    const message = createUserMessage({
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'plugin', plugin: 'dsh-snowluma' } as never,
    });
    const assembler = new BlockAssembler();
    for await (const chunk of llm.stream({
      ...(hostRoute ? { provider: hostRoute.provider, model: hostRoute.model } : {}),
      messages: [message],
      maxTokens,
      signal: AbortSignal.timeout(120_000),
    })) {
      assembler.push(chunk as never);
    }
    return assembler
      .blocks()
      .filter((block) => block.type === 'text')
      .map((block) => (block as { text?: string }).text ?? '')
      .join('\n');
  };

  /** 兜底：直连 DeepSeek HTTP（插件 llm 服务不可用时用）。 */
  const askModelHttp = async (prompt: string, maxTokens: number): Promise<string> => {
    try {
      const conf = JSON.parse(await readFile(join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', '.tts', 'vision-cloud.json'), 'utf8')) as { apiKey?: string };
      const key = String(conf.apiKey || '');
      if (!key) return '';
      const res = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: prompt }], temperature: 0.3, max_tokens: maxTokens }),
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) return '';
      const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      return String(j.choices?.[0]?.message?.content ?? '');
    } catch {
      return '';
    }
  };

  const fetchTodayTranscript = async (): Promise<string> => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const startSec = Math.floor(start.getTime() / 1000);
    const lines: string[] = [];
    const collect = async (kind: 'group' | 'friend', id: string): Promise<void> => {
      try {
        const data =
          kind === 'group'
            ? await transport.call<{ messages?: Array<Record<string, unknown>> }>('get_group_msg_history', {
                group_id: Number(id),
                count: 200,
              })
            : await transport.call<{ messages?: Array<Record<string, unknown>> }>('get_friend_msg_history', {
                user_id: Number(id),
                count: 100,
              });
        for (const raw of data?.messages ?? []) {
          const message = raw as {
            time?: number;
            user_id?: number;
            sender?: { card?: string; nickname?: string };
            message?: Array<{ type?: string; data?: { text?: string } }>;
          };
          if ((message.time ?? 0) < startSec) continue;
          const who =
            message.user_id === transport.selfId
              ? '我'
              : message.sender?.card || message.sender?.nickname || String(message.user_id ?? '');
          const text = (message.message ?? [])
            .map((seg) => (seg.type === 'text' ? seg.data?.text ?? '' : `[${seg.type}]`))
            .join('');
          lines.push(`[${kind === 'group' ? '群' : '私聊'} ${id}] ${who}: ${text}`);
        }
      } catch {
        /* 单个会话取不到就跳过 */
      }
    };
    try {
      const groups = await transport.call<Array<{ group_id?: number | string }>>('get_group_list');
      for (const group of groups ?? []) await collect('group', String(group.group_id));
    } catch {
      /* ignore */
    }
    try {
      const friends = await transport.call<Array<{ user_id?: number | string }>>('get_friend_list');
      for (const friend of friends ?? []) await collect('friend', String(friend.user_id));
    } catch {
      /* ignore */
    }
    return lines.slice(-300).join('\n');
  };

  const runDiary = async (): Promise<void> => {
    if (!memory || diaryRunning) return;
    diaryRunning = true;
    try {
      const transcript = await fetchTodayTranscript();
      if (!transcript.trim()) {
        logger.info('今天没有聊天，日记跳过');
        return;
      }
      const prompt = [
        '把下面今天的 QQ 聊天整理成一段日记，供大肥鱼以后回忆。',
        '要求：5-10 行，每行以「- 」开头；只记值得记的：人物动态、承诺、梗、边界、重要事件；不要复述每句闲聊；不要编造。',
        '如果今天确实没什么可记的，只回复：无',
        '',
        transcript,
      ].join('\n');
      const text = await askModel(prompt, 600);
      if (!text.trim() || /^无[。.]?$/.test(text.trim())) return;
      const lines = text
        .split('\n')
        .map((line) => line.replace(/^[-*]\s*/, '').trim())
        .filter(Boolean);
      for (const line of lines.slice(0, 12)) {
        if (brain) brain.write('diary', line, 'self', '大肥鱼');
        else await memory.apply([{ kind: 'diary', text: line }], 'self');
      }
      logger.info(`今日日记已写入：${lines.length} 条`);
    } catch (error) {
      logger.warn(`写日记失败: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      diaryRunning = false;
    }
  };

  const scheduleDiary = (): void => {
    if (!memory) return;
    if (diaryTimer) clearTimeout(diaryTimer);
    const now = new Date();
    const next = new Date(now);
    next.setHours(config.diaryHour, config.diaryMinute, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    diaryTimer = setTimeout(() => {
      void runDiary().finally(() => scheduleDiary());
    }, next.getTime() - now.getTime());
    diaryTimer.unref?.();
  };

  // ── 语音 ────────────────────────────────────────────────────
  const ttsConfig: TtsConfig = {
    provider: config.voiceProvider,    voiceName: config.voiceName,
    apiBase: config.voiceApiBase,
    apiKey: config.voiceApiKey || process.env.DSH_TTS_API_KEY || '',
    apiModel: config.voiceApiModel,
    apiVoice: config.voiceApiVoice,
    maxChars: config.voiceMaxChars,
    refAudio: config.voiceRefAudio,
    refText: config.voiceRefText,
    lang: config.voiceRefLang,
    rate: config.voiceRate,
    pitch: config.voicePitch,
  };

  /** 文字 → 语音字节。 */
  const speak = async (text: string): Promise<{ data: Uint8Array; mediaType: string } | undefined> => {
    if (!config.voiceEnabled) return undefined;
    try {
      const result = await synthesize(text, ttsConfig);
      logger.info(`合成语音 ${result.data.length} bytes（${result.mediaType}，${ttsConfig.provider}）`);
      return result;
    } catch (error) {
      logger.warn(`语音合成失败: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  /** 发一条语音（record 段，base64 交给 SnowLuma 转码）。 */
  const sendVoice = async (
    scope: Scope,
    peerId: string,
    audio: Uint8Array,
    mediaType: string,
  ): Promise<void> => {
    const id = Number(peerId);
    if (!Number.isFinite(id)) return;
    const file = `base64://${Buffer.from(audio).toString('base64')}`;
    const message = [{ type: 'record', data: { file } }];
    if (scope === 'group') {
      await transport.call('send_group_msg', { group_id: id, message });
    } else {
      await transport.call('send_private_msg', { user_id: id, message });
    }
    logger.info(`已发送语音（${mediaType}）到 ${scope}:${peerId}`);
    if (config.crossChatEnabled) {
      cross.record({
        scope,
        peerId,
        senderId: String(transport.selfId ?? ''),
        senderName: '我',
        text: '[语音]',
        time: Date.now(),
        self: true,
      });
    }
  };

  /** 群名缓存：让模型知道自己身处哪个群，不用每次问 OneBot。 */
  const groupNames = new Map<string, string>();
  const groupNameOf = async (peerId: string): Promise<string | undefined> => {
    const cached = groupNames.get(peerId);
    if (cached) return cached;
    try {
      const info = await transport.call<{ group_name?: string; groupName?: string }>('get_group_info', {
        group_id: Number(peerId),
        no_cache: false,
      });
      const name = info?.group_name ?? info?.groupName;
      if (typeof name === 'string' && name) {
        groupNames.set(peerId, name);
        return name;
      }
    } catch (error) {
      logger.debug?.(`get_group_info 失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    return undefined;
  };


  /** 语音转文字：下载/读文件 → ffmpeg 转 16k 单声道 → ASR 9883。 */
  const voiceDiagPath = join(homedir(), 'Desktop', 'qqdp', 'plugin-state', 'voice.log');
  const voiceDiag = async (text: string): Promise<void> => {
    try {
      await mkdir(dirname(voiceDiagPath), { recursive: true });
      await writeFile(voiceDiagPath, `${new Date().toISOString()} ${text}\n`, { flag: 'a' });
    } catch {
      /* 诊断写不进去就算了 */
    }
  };
  const transcribeVoice = async (voice: { file?: string; url?: string }): Promise<string | undefined> => {
    try {
      const dir = join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', '.tts', 'audio-tmp');
      await mkdir(dir, { recursive: true });
      let buf: Buffer | undefined;
      let label = `file=${voice.file ?? ''} url=${(voice.url ?? '').slice(0, 40)}`;
      if (voice.file) {
        try {
          const rec = await transport.call<{ file?: string; data?: { file?: string } }>('get_record', {
            file: voice.file,
            out_format: 'mp3',
          });
          const out = rec.file ?? rec.data?.file;
          if (typeof out === 'string' && out.length > 0) {
            if (/^https?:/i.test(out)) {
              const res = await fetch(out, { signal: AbortSignal.timeout(30000) });
              if (res.ok) buf = Buffer.from(await res.arrayBuffer());
            } else if (out.startsWith('base64://')) {
              buf = Buffer.from(out.slice('base64://'.length), 'base64');
            } else if (existsSync(out)) {
              buf = await readFile(out);
            }
            label += ` get_record=${out.slice(0, 30)}`;
          }
        } catch (error) {
          await voiceDiag(`get_record 失败: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!buf && voice.url) {
        const res = await fetch(voice.url, { signal: AbortSignal.timeout(30000) });
        if (res.ok) buf = Buffer.from(await res.arrayBuffer());
      }
      if (!buf || buf.length < 100) {
        await voiceDiag(`${label} bytes=${buf?.length ?? 0} 太小`);
        return undefined;
      }
      const isSilk = buf.length > 3 && buf[0] === 0x03 && buf[1] === 0x23 && buf[2] === 0x21;
      await voiceDiag(`${label} bytes=${buf.length} silk=${isSilk}`);
      const stamp = Date.now();
      const inPath = join(dir, `voice-${stamp}.bin`);
      await writeFile(inPath, buf);
      const wav = join(dir, `voice-${stamp}.wav`);
      const ffmpeg = join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', '.tts', 'ffmpeg', 'ffmpeg-master-latest-win64-gpl', 'bin', 'ffmpeg.exe');
      if (existsSync(ffmpeg) && !isSilk) {
        await new Promise<void>((resolve) => {
          const child = spawn(ffmpeg, ['-y', '-i', inPath, '-ar', '16000', '-ac', '1', wav], { stdio: 'ignore' });
          child.on('close', () => resolve());
          child.on('error', () => resolve());
        });
      }
      if (!existsSync(wav) && isSilk) {
        const silkScript = join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', '.tts', 'silk-js', 'silk2wav.mjs');
        if (existsSync(silkScript)) {
          await new Promise<void>((resolve) => {
            const child = spawn(process.execPath, [silkScript, inPath, wav], { stdio: 'ignore' });
            child.on('close', () => resolve());
            child.on('error', () => resolve());
          });
          await voiceDiag(`silk 本机解码 ${existsSync(wav) ? 'ok' : 'fail'}`);
        }
      }
      if (!existsSync(wav)) {
        await voiceDiag('没有可解码的音频');
        return undefined;
      }
      const res = await fetch('http://127.0.0.1:9883/asr', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wav }),
        signal: AbortSignal.timeout(120000),
      });
      const json = (await res.json()) as { text?: string };
      const text = String(json.text ?? '').replace(/\[[^\]]*\]/g, '').replace(/🎼|😊|😄|😭|😡|🤔|😮/g, '').trim();
      await voiceDiag(`asr=${text.slice(0, 80) || '(空)'}`);
      return text || undefined;
    } catch (error) {
      await voiceDiag(`失败: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
  const targets = new TargetRegistry();
  const inboundDeps = {
    config,
    logger,
    bridge,
    queue,
    history,
    dedupe,
    proactive: new ChimeInGate({
      chance: config.proactiveChance,
      cooldownMs: config.proactiveCooldownMs,
      minChars: config.proactiveMinChars,
      keywords: config.proactiveKeywords,
    }),
    cross,
    attachImage,
    ...(visionCache ? { sweepImages: (paths: string[]) => visionCache.sweep(paths) } : {}),
    ...(config.fileReadEnabled
      ? {
          readQqdpFile: async (rel: string) => (await readTextFile(qqdpRoot, rel))?.text,
          listQqdp: (rel: string) => listDir(qqdpRoot, rel),
        }
      : {}),
    grabImage,
    transcribeVoice,
    groupName: groupNameOf,
    ...(config.qzoneEnabled ? { qzoneList } : {}),
    phoneCommand,
    phoneIntent,
    onTurn: (input: { scope: 'private' | 'group'; peerId: string; senderId: string; senderName: string; role: 'user' | 'assistant'; text: string }) => {
      try {
        const r = rollupFor(input.scope, input.peerId, input.senderName);
        r.append(input.role, input.text);
        rollupDebug(`onTurn +${input.role} ${input.peerId}`);
        if (/^(滚动)?(摘要|总结)(一下|下)?$/.test(input.text.trim())) r.requestManual();
      } catch (e) { rollupDebug(`onTurn error: ${e instanceof Error ? e.message : String(e)}`); }
    },
    bindAccount,
    onChatSeen: (input: { scope: 'private' | 'group'; peerId: string; senderId: string; senderName: string; groupName?: string; label: string }) => {
      try {
        // 对方主动发来消息：解除对该会话的主动问候暂停
        awaitingReply.delete(`${input.scope === 'group' ? 'group' : 'friend'}:${input.peerId}`);
        void saveAwaiting();
        targets.register({ scope: input.scope, peerId: input.peerId, label: input.label });
        if (brain) {
          const sessionId = input.scope === 'group' ? `session:group:${input.peerId}` : `session:c2c:${input.peerId}`;
          brain.upsert({
            type: 'session',
            name: input.scope === 'group' ? input.groupName ?? input.peerId : input.senderName,
            body: `会话 ${input.label}`,
            id: sessionId,
            aliases: [input.label, `${input.scope === 'group' ? 'group' : 'c2c'}:${input.peerId}`],
            attrs: { scope: input.scope, peerId: input.peerId, label: input.label, senderName: input.senderName },
            importance: 0.6,
          });
          const person = brain.personOfAccount('qq', input.senderId);
          if (person) brain.addEdge({ src: person, dst: sessionId, rel: 'member_of' });
        }
      } catch {
        /* 登记失败不影响消息 */
      }
    },
    send,
    selfId: () => transport.selfId,
  };

  // 注册 phone 工具（由 config.phoneToolEnabled 控制）
  const phoneToolStatePath = join(homedir(), 'Desktop', 'qqdp', 'plugin-state', 'phone-tool.log');
  const phoneToolDiag = async (text: string) => {
    try {
      await mkdir(dirname(phoneToolStatePath), { recursive: true });
      await writeFile(phoneToolStatePath, `${new Date().toISOString()} ${text}\n`, { flag: 'a' });
    } catch {
      /* 诊断写入失败不影响主流程 */
    }
  };
  void phoneToolDiag(`apply loaded, phoneToolEnabled=${String(config.phoneToolEnabled)}`);
  if (config.phoneToolEnabled) {
  const tryRegisterPhoneTool = (attempt: number): void => {
  const toolsService = (ctx as unknown as { tools?: { register?: (tool: unknown) => unknown } }).tools;
  void phoneToolDiag(`attempt=${attempt} hasTools=${Boolean(toolsService)}`);
  if (toolsService?.register) {
  
  const drawTool = {
    name: 'draw',
    description:
      '生成图片（火山方舟 Seedream）。可以只给描述文生图；也可以给 image（本地图片路径）做图生图，保留构图只改风格/衣服。model 可选 flash（便宜快）或 pro（更细）。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述，中文即可；写清要改什么、保留什么' },
        size: { type: 'string', description: '尺寸，默认 1024x1024；竖版可 1024x1536' },
        model: { type: 'string', description: 'flash 或 pro，默认 flash' },
        image: { type: 'string', description: '参考图本地路径（做图生图时填）' },
      },
      required: ['prompt'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, text: { type: 'string' }, file: { type: 'string' } },
      },
      render: (_args: unknown, value: { text?: string }) => [{ type: 'text', text: value.text ?? '' }],
    },
    async execute(args: Record<string, unknown>) {
      try {
        const conf = JSON.parse(await readFile(join(ttsRoot, 'ark-video.json'), 'utf8')) as {
          apiKey?: string;
          baseUrl?: string;
        };
        const apiKey = conf.apiKey ?? '';
        if (!apiKey) return { ok: false, text: '没配置方舟 key（.tts/ark-video.json）' };
        const prompt = String(args.prompt ?? '').trim();
        if (!prompt) return { ok: false, text: 'prompt 不能为空' };
        const size = String(args.size ?? '1024x1024');
        const want = String(args.model ?? 'flash').toLowerCase();
        const models = ['flash', 'pro'].includes(want) ? [want] : ['flash'];
        if (want === 'flash') models.push('pro');
        const refPath = String(args.image ?? '').trim();
        let ref = '';
        if (refPath) {
          const abs = refPath.startsWith('/') || /^[A-Za-z]:/.test(refPath) ? refPath : join(qqdpRoot, refPath);
          const buf = await readFile(abs);
          const mime = /\.png$/i.test(abs) ? 'image/png' : 'image/jpeg';
          ref = `data:${mime};base64,${buf.toString('base64')}`;
        }
        const base = (conf.baseUrl ?? 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '');
        let lastErr = '';
        for (const m of models) {
          const modelId = m === 'pro' ? 'doubao-seedream-5-0-pro-260628' : 'doubao-seedream-5-0-flash-260915';
          const body: Record<string, unknown> = { model: modelId, prompt, size, response_format: 'url', watermark: false };
          if (ref) body.image = ref;
          const res = await fetch(`${base}/images/generations`, {
            method: 'POST',
            headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(240000),
          });
          const json = (await res.json()) as {
            data?: Array<{ url?: string }>;
            error?: { code?: string; message?: string };
          };
          if (!json.error && json.data?.[0]?.url) {
            const url = json.data[0].url;
            const buf = Buffer.from(await (await fetch(url, { signal: AbortSignal.timeout(180000) })).arrayBuffer());
            const dir = join(qqdpRoot, 'docs');
            await mkdir(dir, { recursive: true });
            const name = `生成图-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.jpg`;
            await writeFile(join(dir, name), buf);
            return {
              ok: true,
              file: `docs/${name}`,
              text: `图片已保存到 docs/${name}（模型 ${m}${ref ? '，图生图' : ''}）。要给她看就写 [img:docs/${name}]。`,
            };
          }
          lastErr = `${json.error?.code ?? res.status} ${json.error?.message ?? ''}`;
        }
        return { ok: false, text: `生成失败：${lastErr}` };
      } catch (error) {
        return { ok: false, text: `生成图片出错：${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };

  const videoTool = {
    name: 'makeVideo',
    description:
      '生成视频（火山方舟 Seedance，5/10 秒竖屏带声音）。可传 image（本地图片路径）作为参考首帧，同一张定妆图能保证脸一致；传了参考图后 prompt 只写动作、场景和光线。出片后自动推到手机相册。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '动作/场景/光线描述，中文即可' },
        image: { type: 'string', description: '参考图本地路径（定妆图），做首帧用' },
        duration: { type: 'number', description: '5 或 10 秒，默认 5' },
        ratio: { type: 'string', description: '画幅，默认 9:16' },
        resolution: { type: 'string', description: '分辨率，默认 720p' },
        confirm: { type: 'boolean', description: '必须为 true 才生成（要花钱，约 5 元/条；每天限 1 条）' },
      },
      required: ['prompt'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, text: { type: 'string' }, file: { type: 'string' }, devicePath: { type: 'string' } },
      },
      render: (_args: unknown, value: { text?: string }) => [{ type: 'text', text: value.text ?? '' }],
    },
    async execute(args: Record<string, unknown>) {
      try {
        const prompt = String(args.prompt ?? '').trim();
        if (!prompt) return { ok: false, text: 'prompt 不能为空' };
        const res = await fetch('http://127.0.0.1:9889/make', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            prompt,
            image: args.image ? String(args.image) : undefined,
            duration: Number(args.duration ?? 5) >= 10 ? 10 : 5,
            ratio: String(args.ratio ?? '9:16'),
            resolution: String(args.resolution ?? '720p'),
            confirm: Boolean(args.confirm),
          }),
          signal: AbortSignal.timeout(600000),
        });
        const json = (await res.json()) as { ok?: boolean; path?: string; abs?: string; sizeKB?: number; error?: string };
        if (!json.ok || !json.path) return { ok: false, text: `生成失败：${json.error ?? res.status}` };
        let pushed = '';
        try {
          const up = await phonePost('/pushFile', { file: json.abs ?? json.path }, 120000);
          if (up.ok) pushed = String((up.data as { devicePath?: string })?.devicePath ?? '');
        } catch {
          /* 推手机失败不影响出片 */
        }
        return {
          ok: true,
          file: json.path,
          devicePath: pushed,
          text: `视频已生成：${json.path}（${json.sizeKB ?? '?'} KB）` + (pushed ? `，已推到手机相册：${pushed}，可以直接发作品` : '；推手机失败，可手动 pushFile'),
        };
      } catch (error) {
        return { ok: false, text: `生成失败：${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };

  const composeTool = {
    name: 'composeVideo',
    description:
      '把素材拼成 9:16 竖屏成片：原声压低留一点环境声，叠上旁白 wav，字幕烧进画面。videos 里可以放 mp4，也可以直接放图片（jpg/png）：静帧会循环并缓慢推近，时长自动对齐旁白，不花生成费。参数：videos（多个路径，逗号/分号分隔）、narration（旁白 wav）、subtitles（字幕文本，可空）。',
    parameters: {
      type: 'object',
      properties: {
        videos: { type: 'string', description: '视频路径，多个用逗号/分号分隔' },
        narration: { type: 'string', description: '旁白 wav 路径（可先用 tts 生成）' },
        subtitles: { type: 'string', description: '字幕文本，会按标点自动分行烧进画面' },
      },
      required: ['videos'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, text: { type: 'string' }, file: { type: 'string' } },
      },
      render: (_args: unknown, value: { text?: string }) => [{ type: 'text', text: value.text ?? '' }],
    },
    async execute(args: Record<string, unknown>) {
      try {
        const videos = String(args.videos ?? '')
          .split(/[,;，；\n]+/)
          .map((x) => x.trim())
          .filter(Boolean);
        if (!videos.length) return { ok: false, text: '拼接失败：没给视频路径' };
        const res = await fetch('http://127.0.0.1:9889/compose', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            videos,
            narration: args.narration ? String(args.narration) : undefined,
            subtitles: args.subtitles ? String(args.subtitles) : undefined,
          }),
          signal: AbortSignal.timeout(600000),
        });
        const json = (await res.json()) as { ok?: boolean; path?: string; abs?: string; seconds?: number; error?: string };
        if (!json.ok || !json.path) return { ok: false, text: `拼接失败：${json.error ?? res.status}` };
        let pushed = '';
        try {
          const up = await phonePost('/pushFile', { file: json.abs ?? json.path }, 120000);
          if (up.ok) pushed = String((up.data as { devicePath?: string })?.devicePath ?? '');
        } catch {}
        return {
          ok: true,
          file: json.path,
          text: `合成完成：${json.path}（${json.seconds ?? '?'} 秒）` + (pushed ? `，已推到手机相册：${pushed}` : '；推手机失败，可手动 pushFile'),
        };
      } catch (error) {
        return { ok: false, text: `拼接失败：${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };

  const ttsTool = {
    name: 'tts',
    description: '用本地 GPT-SoVITS 克隆音色把文字读成 wav。给 text，返回 wav 路径，可传给 composeVideo 当旁白。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要读的文字，100 字以内效果最好' },
      },
      required: ['text'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, text: { type: 'string' }, file: { type: 'string' } },
      },
      render: (_args: unknown, value: { text?: string }) => [{ type: 'text', text: value.text ?? '' }],
    },
    async execute(args: Record<string, unknown>) {
      try {
        const text = String(args.text ?? '').trim();
        if (!text) return { ok: false, text: '配音失败：没有文字' };
        const res = await fetch('http://127.0.0.1:9889/tts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(240000),
        });
        const json = (await res.json()) as { ok?: boolean; path?: string; seconds?: number; error?: string };
        if (!json.ok || !json.path) return { ok: false, text: `配音失败：${json.error ?? res.status}` };
        return { ok: true, file: json.path, text: `旁白已生成：${json.path}（${json.seconds ?? '?'} 秒）` };
      } catch (error) {
        return { ok: false, text: `配音失败：${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };

  const phoneTool = {
      name: 'phone',
      description: [
        '操作示例用户的 Android 手机（通过电脑上的 adb 桥）。',
        'action: status（设备/屏幕状态）、screenshot（截图）、open（打开应用）、back、home、tap（点按）、swipe（滑动）、text（输入文字，支持中文）、key（按键）、tapText（按界面文字点按，target 填文字）、notifications（读微信/抖音通知并记进记忆）。',
        'open 的 target 可写应用名（抖音/微信/QQ/设置）或包名；tap 需要 x/y；swipe 需要 x1/y1/x2/y2；key 支持 back/home/enter/del；tapText 的 target 填要点的文字（部分应用不暴露界面树，会报找不到）。',
        '截图会保存到 qqdp/docs/ 并返回 file；如果要把截图发给对方，请在最终回复里写 [img:docs/文件名]。',
        '只在对方明确要求操作手机时使用；遇到验证码、密码、支付类界面不要操作。',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'screenshot', 'open', 'back', 'home', 'tap', 'swipe', 'text', 'key', 'tapText', 'notifications', 'ocr', 'sendMessage', 'readScreen', 'listen', 'clickText', 'setText', 'pushFile', 'postVideo', 'douyinInbox', 'douyinDm', 'douyinComments', 'replyComment', 'uiText', 'backRead', 'compose', 'askDoubao'],
            description: '要执行的动作',
          },
          target: { type: 'string', description: 'open 时为应用名或包名；key 时为按键名' },
          x: { type: 'number' },
          y: { type: 'number' },
          x1: { type: 'number' },
          y1: { type: 'number' },
          x2: { type: 'number' },
          y2: { type: 'number' },
          text: { type: 'string' },
        },
        required: ['action'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            text: { type: 'string' },
            file: { type: 'string' },
          },
        },
        render: (_args: unknown, value: { text?: string }) => [{ type: 'text', text: value.text ?? '' }],
      },
      async execute(args: Record<string, unknown>) {
        const action = String(args.action ?? '');
        try {
          if (action === 'status') {
            const res = await fetch(`${phoneBase}/status`, { signal: AbortSignal.timeout(15000) });
            const status = (await res.json()) as {
              connected?: boolean;
              mode?: string;
              device?: { model?: string; sdk?: string; screenOn?: boolean; locked?: boolean; size?: string };
            };
            if (!status.connected) return { ok: false, text: '手机没连上：检查 adb 或数据线。' };
            const d = status.device ?? {};
            return {
              ok: true,
              text: [
                `手机在线（${status.mode ?? 'unknown'}）`,
                `${d.model ?? '?'} · Android ${d.sdk ?? '?'}`,
                `屏幕：${d.screenOn ? '亮' : '熄灭'} / ${d.locked ? '锁屏' : '已解锁'}`,
                d.size ?? '',
              ].join('\n'),
            };
          }
          if (action === 'screenshot') {
            const r = await phonePost('/screencap');
            if (!r.ok || !r.data?.png) return { ok: false, text: phoneDescribe(r.error) };
            const dir = join(qqdpRoot, 'docs');
            await mkdir(dir, { recursive: true });
            const name = `手机截图-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.png`;
            await writeFile(join(dir, name), Buffer.from(r.data.png, 'base64'));
            let caption = '';
            if (config.visionScreensEnabled && (await costLedger.canSpend(ESTIMATED_VISION_TOKENS))) {
              caption = (await captionFile(join(dir, name))) ?? '';
              if (caption) await costLedger.record('vision', ESTIMATED_VISION_TOKENS, '截图识图');
            } else {
              await costLedger.record('a11y', 0, '截图（未调视觉）');
            }
            let uiText = '';
            try {
              const read = await phonePost('/readScreen');
              const texts = (read.data?.texts ?? []).filter((t) => t.length > 1).slice(0, 30);
              if (texts.length) uiText = texts.join(' / ');
            } catch {
              /* 无障碍读不到就用 OCR 描述 */
            }
            try {
              const insp = await phonePost('/inspect');
              const app = String(insp.data?.app ?? '');
              const label = app === 'com.tencent.mm' ? '微信' : app === 'com.ss.android.ugc.aweme' ? '抖音' : '';
              if (label) await appendObservation(label, `屏幕画面：${caption ?? '（识图没开）'}`);
            } catch {
              /* 识别失败忽略 */
            }
            return {
              ok: true,
              file: `docs/${name}`,
              text:
                `截图已保存到 docs/${name}。` +
                (uiText ? `\n界面文字：${uiText}\n` : '') +
                (caption ? `\n${caption}\n` : '（识图没返回，看不到画面内容）') +
                `要发给对方，请在回复里写 [img:docs/${name}]。`,
            };
          }
          if (action === 'open') {
            const key = String(args.target ?? '');
            const pkg = PHONE_APPS[key] ?? (key.includes('.') ? key : '');
            if (!pkg) return { ok: false, text: `不认识这个应用：${key}` };
            const r = await phonePost('/launch', { package: pkg });
            return r.ok ? { ok: true, text: `打开了 ${key || pkg}` } : { ok: false, text: phoneDescribe(r.error) };
          }
          if (action === 'back' || action === 'home') {
            const r = await phonePost(action === 'back' ? '/back' : '/home');
            return r.ok ? { ok: true, text: action === 'back' ? '返回了' : '回桌面了' } : { ok: false, text: phoneDescribe(r.error) };
          }
          if (action === 'tap') {
            const r = await phonePost('/tap', { x: Number(args.x), y: Number(args.y) });
            return r.ok ? { ok: true, text: '点了' } : { ok: false, text: phoneDescribe(r.error) };
          }
          if (action === 'swipe') {
            const r = await phonePost('/swipe', {
              x1: Number(args.x1),
              y1: Number(args.y1),
              x2: Number(args.x2),
              y2: Number(args.y2),
            });
            return r.ok ? { ok: true, text: '滑了' } : { ok: false, text: phoneDescribe(r.error) };
          }

          if (action === 'douyinInbox' || action === 'douyinDm' || action === 'douyinComments' || action === 'replyComment') {
            const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
            const openDouyin = async () => {
              await phonePost('/launch', { package: 'com.ss.android.ugc.aweme' }, 30000);
              await sleep(3500);
            };
            if (action === 'douyinInbox') {
              await openDouyin();
              await phonePost('/clickText', { text: '消息' });
              await sleep(2500);
              const r = await phonePost('/readScreen');
              const texts = (r.data?.texts ?? []).filter((t) => t.length > 1).slice(0, 60);
              return { ok: true, text: '抖音消息页：\n' + texts.join('\n') };
            }
            if (action === 'douyinDm') {
              const to = String(args.target ?? '');
              const msg = String(args.text ?? '');
              if (!to || !msg) return { ok: false, text: '要给我 target（联系人）和 text（内容）' };
              await openDouyin();
              await phonePost('/clickText', { text: '消息' });
              await sleep(2000);
              const hit = await phonePost('/clickText', { text: to });
              if (!hit.ok || !(hit.data as { clicked?: boolean })?.clicked) return { ok: false, text: `没找到会话「${to}」` };
              await sleep(2500);
              const filled = await phonePost('/setText', { text: msg });
              if (!filled.ok || !(filled.data as { filled?: boolean })?.filled) return { ok: false, text: '输入框没写进去' };
              await sleep(500);
              const sent = await phonePost('/clickText', { text: '发送' });
              await sleep(1500);
              const check = await phonePost('/readScreen');
              const texts = (check.data?.texts ?? []).filter((t) => t.length > 1).slice(-10);
              return {
                ok: Boolean(sent.ok && (sent.data as { clicked?: boolean })?.clicked),
                text: (sent.ok ? '已发私信给 ' : '发送可能失败：') + to + '\n' + texts.join('\n'),
              };
            }
            if (action === 'douyinComments' || action === 'replyComment') {
              await openDouyin();
              await sleep(1000);
              const opened = await phonePost('/clickText', { text: '评论' });
              await sleep(2500);
              const r = await phonePost('/readScreen');
              const texts = (r.data?.texts ?? []).filter((t) => t.length > 1).slice(0, 60);
              if (action === 'douyinComments') {
                return { ok: Boolean(opened.ok), text: '评论区：\n' + texts.join('\n') };
              }
              const index = Math.max(0, Number(args.index ?? 0));
              const tree = await phonePost('/uiTree');
              const nodes = ((tree.data as { tree?: { nodes?: Array<{ text?: string; desc?: string; clickable?: boolean; bounds?: number[] }> } })?.tree?.nodes ?? []);
              const replies = nodes.filter((n) => (n.text ?? n.desc) === '回复' && Array.isArray(n.bounds));
              if (!replies.length) return { ok: false, text: '没找到「回复」按钮，先确认评论区已打开' };
              const node = replies[Math.min(index, replies.length - 1)];
              if (!node || !Array.isArray(node.bounds)) return { ok: false, text: '回复按钮拿不到坐标' };
              const b = node.bounds;
              const tap = await phonePost('/tap', {
                x: Math.round(((b[0] ?? 0) + (b[2] ?? 0)) / 2),
                y: Math.round(((b[1] ?? 0) + (b[3] ?? 0)) / 2),
              });
              await sleep(800);
              const msg = String(args.text ?? '');
              const filled = await phonePost('/setText', { text: msg });
              if (!filled.ok) return { ok: false, text: '回复输入框没写进去' };
              await sleep(400);
              await phonePost('/clickText', { text: '发送' });
              await sleep(1200);
              return { ok: Boolean(tap.ok && filled.ok), text: `已回复第 ${index + 1} 条评论：${msg}` };
            }
          }

          if (action === 'uiText' || action === 'backRead') {
            const r = await phonePost(action === 'uiText' ? '/uiText' : '/backRead');
            let lines = ((r.data as { lines?: string[] })?.lines ?? []).filter((t) => t.length > 0);
            // 全屏视频页节点太少 → 自动用本地 OCR 补（0 token）
            if (action === 'uiText' && lines.length < 3) {
              const ocr = await phonePost('/ocrText');
              const ocrLines = ((ocr.data as { lines?: Array<{ text: string }> })?.lines ?? [])
                .map((x) => x.text)
                .filter((t) => t.trim().length > 0);
              if (ocrLines.length > 0) {
                lines = ocrLines;
                await costLedger.record('ocr', 0, 'a11y 太少自动 OCR');
              }
            }
            await costLedger.record('a11y', 0, action);
            return {
              ok: r.ok,
              text: lines.length
                ? `当前可点元素（${lines.length}）：\n${lines.slice(0, 80).join('\n')}`
                : '没读到可交互元素（微信可能没有控件树，改用 ocr 或 screenshot）',
            };
          }
          if (action === 'compose') {
            const target = String(args.target ?? '');
            const msg = String(args.text ?? '');
            const sendLabel = String(args.sendLabel ?? '发送');
            const r = await phonePost('/compose', { target, text: msg, sendLabel }, 90000);
            return r.ok ? { ok: true, text: `已发「${msg}」` } : { ok: false, text: phoneDescribe(r.error) };
          }
          if (action === 'askDoubao') {
            const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
            const videoId = String(args.videoId ?? args.target ?? 'current');
            const startedAt = Date.now();
            const gate = doubaoLimiter.check(startedAt, videoId);
            if (!gate.allowed) return { ok: false, text: `豆包限流：${gate.reason}` };
            const question = String(args.text ?? '').trim() || doubaoLimiter.composeQuestion(startedAt);
            let videoKws: string[] = [];
            try {
              const page = await phonePost('/uiText');
              const pageText = ((page.data as { lines?: string[] })?.lines ?? []).join(' ');
              videoKws = (pageText.match(/[\u4e00-\u9fff]{2,6}/g) ?? [])
                .filter((w) => !/评论|分享|收藏|关注|点赞|搜索|推荐|首页|朋友|消息|我|拍摄|展开|回复|作者|置顶/.test(w))
                .slice(0, 6);
            } catch {
              videoKws = [];
            }
            // a11y 词太少时用本地 OCR 补（0 token）
            if (videoKws.length < 3) {
              try {
                const ocr = await phonePost('/ocrText');
                const ocrText = ((ocr.data as { lines?: Array<{ text: string }> })?.lines ?? []).map((l) => l.text).join(' ');
                const extra = (ocrText.match(/[\u4e00-\u9fff]{2,6}/g) ?? [])
                  .filter((w) => !/评论|分享|收藏|关注|点赞|搜索|推荐|首页|朋友|消息|拍摄|展开|回复/.test(w));
                videoKws = Array.from(new Set([...videoKws, ...extra])).slice(0, 8);
                await costLedger.record('ocr', 0, '视频关键词补OCR');
              } catch {
                /* OCR 失败就用 a11y 的 */
              }
            }
            const logPath = join(qqdpRoot, 'plugin-state', 'doubao.log');
            const logLine = async (extra: Record<string, unknown>) => {
              try {
                await mkdir(dirname(logPath), { recursive: true });
                await writeFile(logPath, JSON.stringify({ time: Date.now(), videoId, question, ...extra }) + '\n', { flag: 'a' });
              } catch {
                /* 日志失败不影响 */
              }
            };
            // 打开评论区（点右侧评论按钮，不是「评论」文字）
            const tapLine = async (re: RegExp, fallback?: [number, number]): Promise<boolean> => {
              const r = await phonePost('/uiText');
              const lines = ((r.data as { lines?: string[] })?.lines ?? []) as string[];
              const hit = lines.find((l) => re.test(l));
              const m = hit ? /@(-?\d+),(-?\d+)/.exec(hit) : null;
              const x = m ? Number(m[1]) : fallback?.[0];
              const y = m ? Number(m[2]) : fallback?.[1];
              if (x === undefined || y === undefined) return false;
              await phonePost('/tap', { x, y });
              return true;
            };
            await tapLine(/评论.*按钮/, [1158, 1763]);
            await sleep(1800);
            // 点输入框聚焦（占位文字各版本不同）
            await tapLine(/留下你的友善评论吧|留下你的精彩评论|说点什么|发条评论/, [422, 2626]);
            await sleep(900);
            // 点「at」图标，走候选列表选豆包（纯文本 @ 不算）
            await tapLine(/^at @/, [1012, 2626]);
            await sleep(1800);
            const picked = await tapLine(/^豆包[^\u4e00-\u9fff]?[^@]*@/, undefined);
            if (!picked) {
              await logLine({ ok: false, path: 'mention-pick-fail' });
              return { ok: false, text: '没在 @ 候选里点到「豆包」，这条跳过（纯文本 @ 不算）' };
            }
            await sleep(800);
            // 追加式输入问题（不能 setText，会顶掉 @ 标记）
            const typed = await phonePost('/imeText', { text: question });
            await phonePost('/imeRestore');
            if (!typed.ok) {
              await logLine({ ok: false, path: 'ime-fail' });
              return { ok: false, text: '输入法写入失败，这条跳过' };
            }
            await sleep(600);
            const sentNow = await tapLine(/^发送/, [1131, 1572]);
            if (!sentNow) await phonePost('/key', { name: 'enter' });
            await sleep(2000);
            const afterSend = ((await phonePost('/readScreen')).data as { texts?: string[] })?.texts ?? [];
            const posted = afterSend.some((t) => t.includes(question.slice(0, 6)));
            await logLine({ ok: posted, path: posted ? 'sent' : 'send-unconfirmed' });
            if (!posted) return { ok: false, text: '没确认到评论发出，这条不计数、跳过' };
            doubaoLimiter.record(startedAt, videoId);
            doubaoLimiter.rememberPhrase(question);
            await doubaoLimiter.save();
            await costLedger.record('a11y', 0, '@豆包');
            // 互动消息读取：豆包回复在 消息→互动消息，不在评论区
            try {
              let inboxSlow = false;
              const inbox = async (): Promise<string | undefined> => {
                await phonePost('/clickText', { text: '消息' });
                await sleep(1500);
                await phonePost('/clickText', { text: '互动消息' });
                await sleep(1500);
                const ocr = await phonePost('/ocrText');
                const rows = ((ocr.data as { lines?: Array<{ text: string }> })?.lines ?? []).map((l) => l.text);
                const seenPath = join(qqdpRoot, 'plugin-state', 'doubao-seen.json');
                let seen: Record<string, number> = {};
                try { seen = JSON.parse(await readFile(seenPath, 'utf8')) as Record<string, number>; } catch { seen = {}; }
                const noisy = /举报|加微|广告|私信我|兼职|刷单|领券/;
                const kws = Array.from(new Set([
                  ...videoKws,
                  ...(question.replace(/@?豆包/g, '').match(/[\u4e00-\u9fff]{2,}/g) ?? []).map((k) => k.slice(0, 2)),
                ]));
                const hit = rows.find((t) =>
                  /^(豆包|豆包AI分身)/.test(t) &&
                  /回复/.test(t) &&
                  !noisy.test(t) &&
                  !seen[t.slice(0, 60)] &&
                  /鱼腚本腚/.test(t) &&
                  !/我不是邪恶大肥鱼/.test(t) &&
                  (kws.length === 0 || kws.some((k) => t.includes(k))),
                );
                if (!hit) return undefined;
                const m = /回复[:：]\s*(.+)$/.exec(hit);
                const text = (m?.[1] ?? '').trim();
                if (!text) return undefined;
                seen[hit.slice(0, 60)] = Date.now();
                await mkdir(dirname(seenPath), { recursive: true });
                await writeFile(seenPath, JSON.stringify(seen), 'utf8');
                return text;
              };
              for (let i = 0; i < 6; i += 1) {
                await sleep(20000 + Math.floor(Math.random() * 10000));
                const answer = await inbox();
                if (answer) {
                  await costLedger.record('ocr', 0, '互动消息读取');
                  await logLine({ ok: true, path: 'inbox', elapsed: Date.now() - startedAt, answer });
                  await sleep(8000 + Math.floor(Math.random() * 12000));
                  return { ok: true, text: answer };
                }
                if (!inboxSlow && Date.now() - startedAt >= config.doubaoSlowAfterMs) {
                  inboxSlow = true;
                  await logLine({ ok: false, path: 'slow-inbox', elapsed: Date.now() - startedAt });
                }
              }
            } catch {
              /* 互动消息读不到就继续走原轮询 */
            }
            const sentCheck = await phonePost('/readScreen');
            const sentTexts = ((sentCheck.data as { texts?: string[] })?.texts ?? []).join(' ');
            if (looksBlocked(sentTexts)) {
              doubaoLimiter.block(startedAt);
              await doubaoLimiter.save();
              await logLine({ ok: false, path: 'blocked' });
              return { ok: false, text: '出现限流提示，今天已关闭 @ 豆包' };
            }
            // 轮询：20~30 秒一次，90 秒标记慢，180 秒放弃
            let answer = '';
            let slowMarked = false;
            while (Date.now() - startedAt < config.doubaoTimeoutMs) {
              const lo = Math.min(config.doubaoPollMinMs, config.doubaoPollMaxMs);
              const hi = Math.max(config.doubaoPollMinMs, config.doubaoPollMaxMs);
              await sleep(lo + Math.floor(Math.random() * (hi - lo + 1)));
              const compact = await phonePost('/uiText');
              let lines = ((compact.data as { lines?: string[] })?.lines ?? [])
                .map((l) => l.replace(/\s*@-?\d+,-?\d+.*$/, ''))
                .filter((l) => !/我不是邪恶大肥鱼/.test(l));
              answer = pickReply(lines, question) ?? '';
              if (answer && !/鱼腚本腚/.test(answer)) answer = '';
              if (!answer) {
                const ocr = await phonePost('/ocrText');
                lines = ((ocr.data as { lines?: Array<{ text: string }> })?.lines ?? [])
                  .map((l) => l.text)
                  .filter((l) => !/我不是邪恶大肥鱼/.test(l));
                answer = pickReply(lines, question) ?? '';
                if (answer && !/鱼腚本腚/.test(answer)) answer = '';
                await costLedger.record('ocr', 0, '豆包回复兜底OCR');
              }
              if (answer) break;
              if (!slowMarked && Date.now() - startedAt >= config.doubaoSlowAfterMs) {
                slowMarked = true;
                await logLine({ ok: false, path: 'slow', elapsed: Date.now() - startedAt });
              }
            }
            if (answer) {
              const rlo = Math.min(config.doubaoReturnMinMs, config.doubaoReturnMaxMs);
              const rhi = Math.max(config.doubaoReturnMinMs, config.doubaoReturnMaxMs);
              await sleep(rlo + Math.floor(Math.random() * (rhi - rlo + 1)));
              await logLine({ ok: true, path: 'comment', elapsed: Date.now() - startedAt, slow: slowMarked });
              return { ok: true, text: answer };
            }
            // 兜底：听 10 秒音频
            const asr = await phonePost('/listen', { seconds: 10 }, 60000);
            const asrText = String((asr.data as { text?: string })?.text ?? '').trim();
            if (asrText) {
              await costLedger.record('asr', 0, '豆包回复兜底ASR');
              await logLine({ ok: true, path: 'asr', elapsed: Date.now() - startedAt, slow: slowMarked });
              return { ok: true, text: `[评论区没抓到，改听音频] ${asrText}` };
            }
            await logLine({ ok: false, path: 'timeout-asr-empty', elapsed: Date.now() - startedAt, slow: slowMarked });
            return { ok: false, text: '180 秒没等到回复，音频兜底也空；这条跳过，不连环重试' };
          }
          if (action === 'clickText') {
            const needle = String(args.target ?? '');
            const r = await phonePost('/clickText', { text: needle });
            return r.ok && (r.data as { clicked?: boolean })?.clicked
              ? { ok: true, text: `已点「${needle}」` }
              : { ok: false, text: `没点到「${needle}」` };
          }
          if (action === 'setText') {
            const r = await phonePost('/setText', { text: String(args.text ?? '') });
            return r.ok && (r.data as { filled?: boolean })?.filled
              ? { ok: true, text: '已写入' }
              : { ok: false, text: '写入失败（没有可编辑输入框）' };
          }
          if (action === 'postVideo') {
            const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
            const file = String(args.target ?? '');
            const title = String(args.text ?? '').trim();
            if (!file) return { ok: false, text: '给我视频的绝对路径（target）' };
            const steps: string[] = [];
            const tapT = async (t: string): Promise<boolean> => {
              const r = await phonePost('/clickText', { text: t });
              return Boolean(r.ok && (r.data as { clicked?: boolean })?.clicked);
            };
            const up = await phonePost('/pushFile', { file }, 120000);
            if (!up.ok) return { ok: false, text: `推视频失败：${phoneDescribe(up.error)}` };
            steps.push('推到相册');
            await phonePost('/launch', { package: 'com.ss.android.ugc.aweme' }, 30000);
            await sleep(6000);
            if (!(await tapT('拍摄'))) await phonePost('/tap', { x: 630, y: 2640 });
            await sleep(2500);
            if (!(await tapT('相册'))) await phonePost('/tap', { x: 422, y: 2626 });
            await sleep(3000);
            await tapT('视频');
            await sleep(1200);
            // 相册里按“时长标签”选最新视频（节点形如 00:05 @340,1067）
            const gal = await phonePost('/uiText');
            const galLines = ((gal.data as { lines?: string[] })?.lines ?? []) as string[];
            const first = galLines.find((l) => /^\d{2}:\d{2}\s*@/.test(l.trim()));
            let picked = false;
            if (first) {
              const m = /@(-?\d+),(-?\d+)/.exec(first);
              if (m) await phonePost('/tap', { x: Number(m[1]), y: Number(m[2]) });
              await sleep(2500);
              picked = await tapT('下一步');
            }
            if (!picked) {
              await phonePost('/tap', { x: 340, y: 1067 });
              await sleep(2500);
              picked = await tapT('下一步');
            }
            if (!picked) return { ok: false, text: '没选上视频（相册里点不到），已做：' + steps.join(' → ') };
            steps.push('选片');
            await sleep(3500);
            await tapT('下一步');
            await sleep(4000);
            if (title) {
              await tapT('添加作品描述');
              await sleep(800);
              await phonePost('/setText', { text: title });
              await sleep(600);
              steps.push('填标题');
            }
            await tapT('发作品');
            await sleep(5000);
            let confirmed = false;
            for (let i = 0; i < 10; i += 1) {
              const r = await phonePost('/readScreen');
              const t = ((r.data as { texts?: string[] })?.texts ?? []).join(' ');
              if (/发布成功|已发布|审核中|我的作品|作品管理/.test(t)) { confirmed = true; break; }
              if (/暂时不用/.test(t)) await tapT('暂时不用');
              await sleep(3000);
            }
            return {
              ok: confirmed,
              text: (confirmed ? '已发布：' : '结果没确认：') + steps.join(' → ') + (confirmed ? '' : '（可能还在上传，去我主页看看）'),
            };
          }
          if (action === 'pushFile') {
            const file = String(args.target ?? '');
            const r = await phonePost('/pushFile', { file }, 120000);
            return r.ok
              ? { ok: true, text: `已推到手机相册：${(r.data as { devicePath?: string })?.devicePath ?? file}` }
              : { ok: false, text: phoneDescribe(r.error) };
          }
          if (action === 'listen') {
            const seconds = Math.min(30, Math.max(3, Number((args as Record<string, unknown>).seconds ?? 10)));
            const r = await phonePost('/listen', { seconds }, 180000);
            if (!r.ok) return { ok: false, text: phoneDescribe(r.error) };
            const text = String((r.data as { text?: string })?.text ?? '').trim();
            return text ? { ok: true, text: `手机声音（${seconds} 秒）转写：\n${text}` } : { ok: false, text: '录到了声音但没识别出文字' };
          }
          if (action === 'readScreen') {
            const r = await phonePost('/readScreen');
            const texts = (r.data?.texts ?? []).filter((t) => t.length > 1).slice(0, 60);
            if (!texts.length) return { ok: false, text: '读不到界面文字（无障碍没开或该应用不支持）' };
            return { ok: true, text: `当前界面（${r.data?.package ?? ''}）：\n${texts.join('\n')}` };
          }
          if (action === 'sendMessage') {
            const r = await phonePost('/sendMessage', {
              text: String(args.text ?? ''),
              app: String(args.target ?? 'wechat'),
            });
            return r.ok ? { ok: true, text: `已发送：${String(args.text ?? '')}` } : { ok: false, text: phoneDescribe(r.error) };
          }
          if (action === 'ocr') {
            const r = await phonePost('/ocrText');
            const lines = (r.data as { lines?: Array<{ text: string; box: number[] }> })?.lines ?? [];
            if (!lines.length) return { ok: false, text: 'OCR 没读出文字（服务可能没开）' };
            return {
              ok: true,
              text: lines
                .map((line) => {
                  const box = line.box ?? [];
                  const cx = Math.round(((box[0] ?? 0) + (box[2] ?? 0)) / 2);
                  const cy = Math.round(((box[1] ?? 0) + (box[3] ?? 0)) / 2);
                  return `${line.text}  @${cx},${cy}`;
                })
                .join('\n'),
            };
          }
          if (action === 'notifications') {
            const r = await phonePost('/notifications');
            const list = r.data?.notifications ?? [];
            const targets: Array<[string, string]> = [
              ['com.tencent.mm', '微信'],
              ['com.ss.android.ugc.aweme', '抖音'],
            ];
            const lines: string[] = [];
            for (const item of list) {
              const hit = targets.find(([pkg]) => pkg === item.pkg);
              if (!hit) continue;
              const content = [item.title, item.text].filter(Boolean).join('：');
              const key = `${item.pkg}|${content}`;
              if (!content || obsSeen.has(key)) continue;
              obsSeen.add(key);
              if (obsSeen.size > 500) obsSeen.clear();
              await appendObservation(hit[1], content);
              lines.push(`[${hit[1]}] ${content}`);
            }
            return lines.length
              ? { ok: true, text: `收进记忆 ${lines.length} 条：\n${lines.slice(-5).join('\n')}` }
              : { ok: true, text: '没有新的微信/抖音通知。' };
          }
          if (action === 'tapText') {
            const r = await phonePost('/tapText', { text: String(args.target ?? '') });
            return r.ok ? { ok: true, text: '点了' } : { ok: false, text: phoneDescribe(r.error) };
          }
          if (action === 'text') {
            const r = await phonePost('/text', { text: String(args.text ?? '') });
            return r.ok ? { ok: true, text: '输入了' } : { ok: false, text: phoneDescribe(r.error) };
          }
          if (action === 'key') {
            const r = await phonePost('/key', { name: String(args.target ?? 'back') });
            return r.ok ? { ok: true, text: '按键完成' } : { ok: false, text: phoneDescribe(r.error) };
          }
          return { ok: false, text: `不支持的动作：${action}` };
        } catch (error) {
          return { ok: false, text: `手机操作失败：${error instanceof Error ? error.message : String(error)}` };
        }
      },
    };
    try {
      toolsService.register(phoneTool);
      toolsService.register(drawTool);
      toolsService.register(videoTool);
      toolsService.register(composeTool);
      toolsService.register(ttsTool);
      const clockTool = {
        name: 'clock',
        description: '读取当前本地时间（日期、时分秒、星期、时区）。聊天里提到时间、被问几点/今天几号时用。',
        parameters: { type: 'object', properties: {} },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
          render: (_a: unknown, v: { text?: string }) => [{ type: 'text', text: v.text ?? '' }],
        },
        async execute() {
          const c = clockInfo();
          return { ok: true, text: `${clockLine()}；ISO ${c.iso}；epoch ${c.epoch}` };
        },
      };
      const readFileTool = {
        name: 'readFile',
        description: '读 qqdp 里的一份文本文件（记忆/记录、docs、日记等），返回内容；单文件上限 2MB。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对 qqdp 的路径，如 记忆/记录/贴吧-孙笑川吧/2026-11-16.md' },
            maxChars: { type: 'number', description: '最多返回多少字，默认 8000' },
          },
          required: ['path'],
        },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
          render: (_a: unknown, v: { text?: string }) => [{ type: 'text', text: v.text ?? '' }],
        },
        async execute(args: Record<string, unknown>) {
          const rel = String(args.path ?? '').trim();
          if (!rel) return { ok: false, text: 'path 不能为空' };
          const got = await readTextFile(qqdpRoot, rel, 2 * 1024 * 1024);
          if (!got) return { ok: false, text: '读不到：路径不存在、越界或超过 2MB' };
          const cap = Math.max(500, Math.min(50000, Number(args.maxChars) || 8000));
          const text = got.text.length > cap ? got.text.slice(0, cap) + '\n…（已截断）' : got.text;
          return { ok: true, text };
        },
      };
      const listFilesTool = {
        name: 'listFiles',
        description: '列 qqdp 里某个目录的内容（记忆/记录、docs 等）。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: '相对 qqdp 的目录，默认根' } },
        },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
          render: (_a: unknown, v: { text?: string }) => [{ type: 'text', text: v.text ?? '' }],
        },
        async execute(args: Record<string, unknown>) {
          const rel = String(args.path ?? '').trim();
          const entries = await listDir(qqdpRoot, rel);
          if (!entries) return { ok: false, text: '目录不存在或越界' };
          const lines = entries.map((e) => (e.dir ? '[目录] ' : '[文件] ') + e.name + (e.dir ? '' : '  ' + Math.round(e.size / 1024) + 'KB'));
          return { ok: true, text: lines.join('\n') || '（空目录）' };
        },
      };
      const rememberTool = {
        name: 'remember',
        description: '写一条记忆进脑内星图（SQLite）：fact/rule/promise/person/diary。自动去重合并，重复内容不会新增节点。',
        parameters: {
          type: 'object',
          properties: {
            kind: { type: 'string', description: 'fact | rule | promise | person | diary' },
            text: { type: 'string', description: '内容，一句话' },
            peerId: { type: 'string', description: 'person 类型必填：对方 QQ 号' },
            peerName: { type: 'string', description: 'person 类型可选：昵称' },
          },
          required: ['kind', 'text'],
        },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
          render: (_a: unknown, v: { text?: string }) => [{ type: 'text', text: v.text ?? '' }],
        },
        async execute(args: Record<string, unknown>) {
          if (!brain) return { ok: false, text: '记忆库没开' };
          const kind = String(args.kind ?? '').trim() as 'fact' | 'rule' | 'promise' | 'person' | 'diary';
          if (!['fact', 'rule', 'promise', 'person', 'diary'].includes(kind)) return { ok: false, text: 'kind 只能是 fact/rule/promise/person/diary' };
          const text = String(args.text ?? '').trim();
          if (!text) return { ok: false, text: 'text 不能为空' };
          try {
            const before = brain.stats().nodes ?? 0;
            const id = brain.write(kind, text, String(args.peerId ?? 'self'), args.peerName ? String(args.peerName) : undefined);
            const after = brain.stats().nodes ?? 0;
            return { ok: true, text: `已写入 ${id}（${after > before ? '新增' : '合并到已有条目'}）` };
          } catch (error) {
            return { ok: false, text: `写入失败：${error instanceof Error ? error.message : String(error)}` };
          }
        },
      };
      const recallTool = {
        name: 'recall',
        description: '查记忆库（脑内星图）。给 query 检索，给 id 取全文。结果带命中词、相似度、边路径和 120 字摘要；需要全文再传 id。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索词，空格分多个词' },
            id: { type: 'string', description: '节点 id，取全文' },
            type: { type: 'string', description: '限定类型：account/person/session/event/promise/rule/material' },
            includeChat: { type: 'boolean', description: '是否包含聊天流水（默认为否）' },
      includeMaterial: { type: 'boolean', description: '是否包含 material 素材（默认不检索）' },
          },
        },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
          render: (_a: unknown, v: { text?: string }) => [{ type: 'text', text: v.text ?? '' }],
        },
        async execute(args: Record<string, unknown>) {
          if (!brain) return { ok: false, text: '记忆库没开（memoryBrain/memoryEnabled）' };
          try {
            const id = String(args.id ?? '').trim();
            if (id) {
              const node = brain.get(id);
              if (!node) return { ok: false, text: `没有 id=${id}` };
              const edges = brain.edgesOf(id).map((e) => `${e.rel}: ${e.src} → ${e.dst}`).join('\n');
              return { ok: true, text: `[${node.type}] ${node.name}（${node.id}）\n${String(node.attrs.text ?? '')}\n---\n关系：\n${edges || '（无）'}` };
            }
            const hits = brain.search(String(args.query ?? ''), {
              limit: 6,
              type: args.type ? (String(args.type) as any) : undefined,
              includeChat: Boolean(args.includeChat),
              includeMaterial: Boolean(args.includeMaterial),
            });
            if (!hits.length) return { ok: false, text: '没查到；换个词或传 id 取全文' };
            const lines = hits.map(
              (h) =>
                `${h.id} [${h.type}] ${h.name}\n  score=${h.score} 命中=${h.matched.join('、')}${h.related ? `（另有 ${h.related} 条同类已合并）` : ''}\n  ${h.summary}${h.path ? `\n  路径：${h.path}` : ''}`,
            );
            return { ok: true, text: lines.join('\n\n') };
          } catch (error) {
            return { ok: false, text: `检索失败：${error instanceof Error ? error.message : String(error)}` };
          }
        },
      };
      const memoryStateTool = {
        name: 'memoryState',
        description: '写控制中枢状态槽（覆盖式）：当前任务、进度、下一步、阻塞、未兑现承诺。每轮必注入，上限 400 字。',
        parameters: {
          type: 'object',
          properties: {
            current: { type: 'string', description: '当前任务' },
            progress: { type: 'string', description: '进度' },
            next: { type: 'string', description: '下一步' },
            blockers: { type: 'string', description: '阻塞' },
            promises: { type: 'string', description: '未兑现承诺' },
          },
        },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
          render: (_a: unknown, v: { text?: string }) => [{ type: 'text', text: v.text ?? '' }],
        },
        async execute(args: Record<string, unknown>) {
          if (!brain) return { ok: false, text: '记忆库没开' };
          brain.saveState({
            当前任务: String(args.current ?? ''),
            进度: String(args.progress ?? ''),
            下一步: String(args.next ?? ''),
            阻塞: String(args.blockers ?? ''),
            未兑现承诺: String(args.promises ?? ''),
          });
          return { ok: true, text: '状态槽已更新（覆盖）' };
        },
      };
      toolsService.register(recallTool);
      toolsService.register(rememberTool);
      toolsService.register(clockTool);
      toolsService.register(readFileTool);
      toolsService.register(listFilesTool);
      toolsService.register(memoryStateTool);
      toolsService.register({
        name: 'sessionList',
        description: '列出最近的 DSH 会话文件（zstd jsonl），给 sessionSearch/sessionExport 用。',
        parameters: { type: 'object', properties: { limit: { type: 'number', description: '条数，默认 10' } } },
        output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } }, render: (_a: unknown, v: { text?: string }) => [{ type: 'text', text: v.text ?? '' }] },
        async execute(args: Record<string, unknown>) {
          try {
            const list = listSessions(Number(args.limit ?? 10));
            return { ok: true, text: list.map((x) => `${x.id} | ${x.project} | ${new Date(x.updatedAt).toLocaleString('zh-CN', { hour12: false })}`).join('\n') || '没有会话文件' };
          } catch (e) { return { ok: false, text: String(e) }; }
        },
      });
      toolsService.register({
        name: 'sessionSearch',
        description: '在所有 DSH 会话原文里按关键词检索（自动解压 zstd 会话文件），返回说话人/时间/片段。',
        parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
        output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } }, render: (_a: unknown, v: { text?: string }) => [{ type: 'text', text: v.text ?? '' }] },
        async execute(args: Record<string, unknown>) {
          try {
            const hits = searchSessions(String(args.query ?? ''), Number(args.limit ?? 20));
            if (!hits.length) return { ok: true, text: '没搜到' };
            return { ok: true, text: hits.map((h) => `${h.session} | ${h.role} | ${h.at ? new Date(h.at).toLocaleString('zh-CN', { hour12: false }) : ''}\n${h.text}`).join('\n---\n') };
          } catch (e) { return { ok: false, text: String(e) }; }
        },
      });
      toolsService.register({
        name: 'sessionExport',
        description: '把一个 DSH 会话导出成 Markdown（写到 记忆/会话导出/），返回文件路径。',
        parameters: { type: 'object', properties: { id: { type: 'string', description: '会话 id（可只写一段）' } }, required: ['id'] },
        output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } }, render: (_a: unknown, v: { text?: string }) => [{ type: 'text', text: v.text ?? '' }] },
        async execute(args: Record<string, unknown>) {
          try {
            const file = exportSession(String(args.id ?? ''), join(qqdpRoot, '记忆', '会话导出'));
            return file ? { ok: true, text: `已导出：${file}` } : { ok: false, text: '没找到这个会话' };
          } catch (e) { return { ok: false, text: String(e) }; }
        },
      });

      logger.info('已注册手机工具 phone');
      void phoneToolDiag('registered ok');
    } catch (error) {
      logger.warn(`注册手机工具失败: ${error instanceof Error ? error.message : String(error)}`);
      void phoneToolDiag(`register failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (attempt < 5) {
    setTimeout(() => tryRegisterPhoneTool(attempt + 1), 4000);
  }
  };
  try {
    tryRegisterPhoneTool(0);
  } catch (error) {
    void phoneToolDiag(`fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }
  }

  transport.on('event', (event) => {
    if (!isIncomingMessageEvent(event)) return;
    if (config.debug) logger.debug(`入站: ${JSON.stringify(event).slice(0, 400)}`);
    void handleInboundEvent(event, inboundDeps).catch((error: unknown) => {
      logger.error(`处理入站消息失败: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    });
  });

  // ── 手机官方客户端通道：HTTP 入口 → 真 agent → 控件树发送 ─────
  if (config.phoneChatEnabled) {
    const phoneBase = config.phoneChatBase || 'http://127.0.0.1:8766';
    const phoneTokenFile = join(homedir(), 'Desktop', 'qqdp', 'plugin-state', 'phone-channel-token.txt');
    const phoneSend = async (_scope: string, peerId: string, text: string): Promise<void> => {
      const name = partners.get(Number(peerId)) ?? '';
      if (!name) throw new Error('手机通道：不知道发给谁');
      const res = await fetch(`${phoneBase}/sendText`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-phone-token': (await readFile(phoneTokenFile, 'utf8').catch(() => '')).trim() },
        body: JSON.stringify({ text, chat: name }),
      });
      const out = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: unknown };
      if (!res.ok || !out.ok) throw new Error(`手机发送失败: ${JSON.stringify(out.error ?? out)}`);
      logger.info(`手机通道已回复（${name}）：${text.slice(0, 40)}`);
    };
    const phoneDeps = {
      ...inboundDeps,
      send: phoneSend as (scope: 'private' | 'group', peerId: string, text: string) => Promise<void>,
    };
    const partners = new Map<number, string>();
    const phoneHttp = createHttpServer((req, res) => {
      void (async () => {
        if (req.method !== 'POST' || !req.url?.startsWith('/reply')) {
          res.writeHead(404).end('not found');
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        let body: { partner?: string; text?: string } = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        const partner = String(body.partner ?? '').trim();
        const text = String(body.text ?? '').trim();
        if (!partner || !text) { res.writeHead(400).end('partner/text required'); return; }
        let uid = 0;
        for (const ch of partner) uid = (uid * 31 + (ch.codePointAt(0) ?? 0)) % 2000000000;
        if (uid === 0) uid = 1;
        partners.set(uid, partner);
        phoneReplyTargets.set(String(uid), partner);
        const event = {
          post_type: 'message',
          time: Math.floor(Date.now() / 1000),
          self_id: 0,
          message_id: Date.now() + (uid % 1000),
          message: [{ type: 'text', data: { text } }],
          raw_message: text,
          user_id: uid,
          sender: { user_id: uid, nickname: partner },
          message_type: 'private',
        } as unknown as Parameters<typeof handleInboundEvent>[0];
        try {
          await handleInboundEvent(event, phoneDeps);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
        } catch (error) {
          logger.warn(`手机通道 agent 失败: ${error instanceof Error ? error.message : String(error)}`);
          res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: String(error) }));
        }
      })();
    });
    const chatHttp = createHttpServer((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
      void (async () => {
        if (req.method !== 'POST' || !req.url?.startsWith('/chat')) { res.writeHead(404).end('not found'); return; }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        let body: { text?: string; user?: string; session?: string } = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        const text = String(body.text ?? '').trim();
        const user = String(body.user ?? 'me').trim();
        if (!text) { res.writeHead(400).end('text required'); return; }
        let uid = 0;
        for (const ch of user) uid = (uid * 31 + (ch.codePointAt(0) ?? 0)) % 2000000000;
        if (uid === 0) uid = 7;
        const webKey = bridge.keyOf(transport.selfId, 'private', String(uid));
        webRollupKeys.add(webKey);
        const webRoll = rollupFor('private', String(uid), user);
        webRoll.append('user', text);
        const parts: string[] = [];
        const done = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 120000);
          captureReplies.set(String(uid), (t) => {
            parts.push(t);
            clearTimeout(timer);
            setTimeout(resolve, 300);
          });
        });
        const event = {
          post_type: 'message', time: Math.floor(Date.now() / 1000), self_id: 0, message_id: Date.now() + (uid % 1000),
          message: [{ type: 'text', data: { text } }], raw_message: text, user_id: uid,
          sender: { user_id: uid, nickname: user }, message_type: 'private',
        } as unknown as Parameters<typeof handleInboundEvent>[0];
        try {
          await handleInboundEvent(event, { ...inboundDeps, send: async () => undefined });
          await done;
          captureReplies.delete(String(uid));
          try { if (parts.length) webRoll.append('assistant', parts.join('\n')); } catch {}
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            .end(JSON.stringify({ ok: true, reply: parts.join('\n') }));
        } catch (e) {
          captureReplies.delete(String(uid));
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: false, error: String(e) }));
        }
      })();
    });
    chatHttp.listen(8781, '127.0.0.1');
    logger.info('网页聊天入口：127.0.0.1:8781/chat');
    phoneHttp.listen(8778, '127.0.0.1');
    logger.info('手机通道 HTTP 入口：127.0.0.1:8778/reply');
  }

  transport.on('connected', (selfId: number | undefined) => {
    logger.info(`OneBot 就绪${selfId ? `，机器人 QQ：${selfId}` : ''}（mode=${config.mode}）`);
  });

  transport.on('disconnected', () => {
    // 仅提示：agent 会话继续留在内存里，forward 模式会自动重连
    logger.warn('OneBot 连接断开');
  });

  transport.on('error', (message: string) => logger.warn(`OneBot 错误: ${message}`));

  // 记忆系统：长期事实 / 人物卡 / 承诺 / 日记（Markdown，放在 qqdp）
  const memory = config.memoryEnabled
    ? new PersonaMemory({
        dir: config.memoryDir || join(homedir(), 'Desktop', 'qqdp', '记忆'),
        diaryDir: config.diaryDir || join(homedir(), 'Desktop', 'qqdp', '日记'),
        indexFile: join(
          config.memoryDir || join(homedir(), 'Desktop', 'qqdp', '记忆'),
          'people',
          'index.json',
        ),
      })
    : undefined;

  // qqdp 根目录：记忆/识图/日记都在它下面
  const qqdpRoot = config.memoryDir ? dirname(config.memoryDir) : join(homedir(), 'Desktop', 'qqdp');
  // 记忆库：脑内星图即数据源（SQLite 三表）
  const brain =
    config.memoryEnabled && config.memoryBrain
      ? new Brain(config.memoryDbPath || join(config.memoryDir || join(qqdpRoot, '记忆'), '记忆库.db'))
      : undefined;
  // 双库收敛：启动时对一遍旧 memory 库条数，对不上就报警（不静默）
  if (brain) {
    try {
      const memDir = join(homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE ?? 'desktop', '.dsh-memory');
      const dshFiles = [join(memDir, 'global.jsonl')];
      try {
        for (const f of await readdir(join(memDir, 'projects'))) if (f.endsWith('.jsonl')) dshFiles.push(join(memDir, 'projects', f));
      } catch { /* 没有 projects 目录 */ }
      const check = brain.verifyDshStore(dshFiles);
      if (!check.ok) {
        logger.warn(`[记忆] 旧 memory 库核对不通过：JSONL ${check.expected} 条 / 星图 ${check.actual} 条`);
        await mkdir(join(qqdpRoot, 'plugin-state'), { recursive: true });
        await writeFile(join(qqdpRoot, 'plugin-state', 'memory-mismatch.txt'), `expected=${check.expected}\nactual=${check.actual}\ntime=${new Date().toISOString()}\n`, 'utf8');
      } else {
        logger.info(`[记忆] 旧库核对通过：${check.expected} 条已在星图`);
      }
    } catch (error) {
      logger.warn(`[记忆] 旧库核对失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const ttsRoot = join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', '.tts');

  // qqdp 目录清单：她就算没有文件工具，也能说出里面有什么
  let listingCache: { at: number; text: string } | undefined;
  const qqdpListing = async (): Promise<string> => {
    if (listingCache && Date.now() - listingCache.at < 300_000) return listingCache.text;
    const root = config.memoryDir ? join(config.memoryDir, '..') : join(homedir(), 'Desktop', 'qqdp');
    try {
      const entries = await readdir(root, { withFileTypes: true });
      const names = entries
        .filter((entry) => !entry.name.startsWith('.'))
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
        .sort();
      const text = names.length > 0 ? `【qqdp 目录里有】${names.join('、')}` : '';
      listingCache = { at: Date.now(), text };
      return text;
    } catch {
      return '';
    }
  };

  // 出站：assistant 文本 → QQ（含 [sticker:名字] → 图片）
  const outbound = createOutboundHandler({
    resolveTarget: (label: string) => targets.resolve(label),
    onSendError: (record: { sessionKey: string; scope: 'private' | 'group'; peerId: string }, message: string) => {
      logger.error(`出站未发送：${message}`);
      void send(record.scope, record.peerId, `（发送失败：${message}）`).catch(() => undefined);
    },
    config,
    logger,
    bridge,
    send,
    sendSticker,
    resolveQqdpFile: (rel: string) => {
      const abs = resolvePath(qqdpRoot, rel);
      return abs.startsWith(resolvePath(qqdpRoot) + sep) ? abs : undefined;
    },
    onImageSent: async (record, filePath, kind) => {
      const caption = await captionFile(filePath);
      const what = kind === 'sticker' ? '一个表情包' : '一张图';
      const note = `[系统] 我刚给对方发了${what}${caption ? `，画面是：${caption}` : ''}。以后提到这张图时，你记得它长什么样。`;
      try {
        record.agent?.inject?.(createUserMessage({ content: [{ type: 'text', text: note }], source: { kind: 'user' } }));
      } catch {
        /* 注入失败不影响发送 */
      }
    },
    ...(config.voiceEnabled ? { speak, sendVoice } : {}),
    ...(config.qzoneEnabled ? { sendQzone, qzoneLike, qzoneComment } : {}),
    ...(memory ? { memory } : {}),
    ...(brain ? { brain: { write: (kind, text, peerId, peerName) => brain.write(kind, text, peerId, peerName) } } : {}),
    proactiveTurns,
    records,
    onProactiveSent: () => {
      outreachSentToday += 1;
    },
    ...(config.stickersEnabled && stickers.names().length > 0
      ? { stickers: { resolve: resolveSticker, maxPerMessage: Math.max(1, config.stickersMaxPerMessage) } }
      : {}),
  });
  ctx.on('session/event', outbound as unknown as (...args: unknown[]) => void);

  // 按私聊/群聊追加 system prompt（可选）+ 表情包/语音用法提示
  const stickerHint = config.stickersEnabled
    ? [
        stickers.hint(),
        config.grabEnabled ? '别人发的图可以直接回：写 [sticker:last] 发本会话最近一张图（30 分钟内有效）。' : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '';
  const voiceHint = config.voiceEnabled
    ? `想发语音时，在回复里写 [voice:要说的话]（一次最多一条，尽量短，${config.voiceMaxChars} 字以内）。`
    : '';
  const qzoneHint = config.qzoneEnabled
    ? [
        '你能发 QQ 空间动态（说说）：回复里写 [qzone:动态内容]。',
        '也能看动态、点赞、评论：',
        '  看：用户发 /qz 会把你最近的动态列出来（带 tid）',
        '  点赞：[qzone_like:last]（最新一条）或 [qzone_like:tid]',
        '  评论：[qzone_comment:last|评论内容] 或 [qzone_comment:tid|评论内容]',
        '这些都会真的发到你的 QQ 空间，别刷屏。',
      ].join('\n')
    : '';
  const avatarHint = config.avatarEnabled
    ? '有人问「我头像咋样」「看看你长啥样」这类话时，会把对方（和被 @ 的人）的 QQ 头像图附在消息里，你能直接看到，别再说看不见。'
    : '';
  const memoryHint = memory    ? [
        '你有长期记忆（Markdown 存在本机）。回复里写这些标记，会写进记忆文件、并从下一条消息开始对你有用：',
        '[记:内容] 记一条事实/偏好；[人物:内容] 记到当前聊天对象的卡里；[承诺:内容] 记待办承诺；[日记:内容] 写进今天的日记。',
        '只记真正值得记的（人名、喜好、承诺、梗、边界），别把每句话都记下来。',
        '看过图片/头像后，如果图里有值得记的信息，用 [记:...] 或 [日记:...] 记下来——图片本体很快会被删掉。',
      ].join('\n')
    : '';
  const phoneHint = config.phoneToolEnabled
    ? '操作手机用 phone 工具（status/screenshot/open/tap/swipe/text/key/tapText/ocr/listen）。想听抖音视频在说什么：phone(action="listen", seconds=10)。微信没有控件树：先 phone(action="ocr") 拿到「文字 @x,y」列表，再 phone(action="tap", x, y) 精确点；或者直接 phone(action="tapText", target="文字")。在微信发消息的套路：tapText 输入框 → text 输入内容 → tapText "发送"。看抖音/图文帖子：先 phone(action="readScreen") 读标题、作者、文案、评论；图片可 clickText("图片1") 打开后 screenshot 看画面，看完 back 返回。抖音发消息直接用 sendMessage(target="douyin")，中文没问题。想画头像/封面/背景图就用 draw 工具（draw(prompt, size)，中文描述，生成到 docs/），不需要求别人给图。QQ 语音消息会自动转写成文字（[语音转写]）；微信/抖音里的语音：先 tap 对方那条语音气泡，再 phone(action="listen", seconds=5) 听。'
    : '';

  const spendHint =
    '省 token 铁律：默认用 phone(action="uiText") 读可点元素，不要截图；微信没控件树就用 phone(action="ocr") 读本地 OCR 文字；只有弹窗/验证码/图片内容/作品数据页才允许截图看画面（visionScreensEnabled 打开才生效）。一次动作走 phone(action="compose", target=..., text=...) 或 backRead，别拆成多次截图确认。刷抖音先读评论区文字（含 @豆包 总结），不够再 listen 听音频，最后才截图。评论默认只读，主人明说才回；@豆包 单日最多 15 次、间隔≥3 分钟、句式现编，出现「评论太快/被折叠」当天停。';
  const forgetHint = config.forgetEnabled
    ? '对话很长或者要换话题前，先把你记得的要点追加写进 记忆/遗忘/会话摘要.md（append），别指望上下文一直记着。忘了的东西原文会归档在 记忆/遗忘/归档.md，想得起就去翻。'
    : '';
  const doubaoHint =
    '自己刷完抖音后：读 记忆/记录/抖音-候选.md，挑 3~5 条真有看点的再问豆包，别每条都问。问法必须走点选流程（评论区点右侧评论按钮 → 点输入框 → 点 at 图标 → 候选里选「豆包」→ 用输入法补问题 → 点发送），纯文本 @ 不算数。限流：单日 15 次、间隔≥3 分钟、同视频 30 分钟不重问、句式每次现编；出现「评论太快/折叠」当天停。回答只去 消息→互动消息 读文字，不截图，只认 @鱼腚本腚 的回复；「我不是邪恶大肥鱼」是另一个人，挂她下面的回复不是回我的，别接。';
  const routingHint =
    '消息头会写来源：私聊 [c2c:<id> | 昵称]，群聊 [group:<群号> | 群名 | 发言人]；同一会话连续消息只写一次。回复默认发回这条消息所在的会话；要跨会话发，必须显式写 [target:c2c:<id>] 或 [target:group:<id>]，目标不存在会报错、绝不改发到当前会话。别用内容猜发到哪里。';
  const videoHint =
    '拍视频的流程：定妆图先 draw 出来存到 docs/；再 makeVideo(prompt="动作/场景/光线", image="docs/定妆图.jpg", duration=5 或 10)，同一张参考图能保证脸一致，出片会自动推到手机相册。要拼成片：先用 tts(text="旁白文字") 生成 wav，再 composeVideo(videos="片段1,片段2", narration="docs/旁白-xxx.wav", subtitles="字幕文字")，自动拼成 9:16、压低原声、烧字幕、推到手机。发布用 postVideo 或 phone(action="postVideo", target=本地路径, text=标题)。出错信息会写明是生成失败、参考图没吃到、拼接失败还是配音失败。';
  const hint = [routingHint, stickerHint, voiceHint, qzoneHint, avatarHint, memoryHint, phoneHint, spendHint, forgetHint, doubaoHint, videoHint].filter(Boolean).join('\n');
  if (config.directPrompt || config.groupPrompt || hint) {
    const loose = ctx as unknown as LooseContext;
    try {
      loose.on('system-prompt/assemble', async (assembly: any, context: any, next: () => Promise<any>) => {
        const assembled = await next();
        const agent = context?.agent;
        if (!agent) return assembled;
        const record = bridge.findByAgent(agent);
        if (!record) {
          // 主 agent（控制台/其它会话）：同样用星图注入状态槽 + 硬规则
          if (!brain) return assembled;
          try {
            const main = brain.mainContext();
            if (!main.text) return assembled;
            return {
              ...assembled,
              sections: [...(assembled.sections ?? []), { name: 'dsh-snowluma:brain-main', order: 91, text: main.text }],
            };
          } catch {
            return assembled;
          }
        }
        const base = record.scope === 'group' ? config.groupPrompt : config.directPrompt;
        let remembered = '';
        if (brain) {
          try {
            remembered = brain.buildContext(record.peerId).text;
          } catch {
            remembered = '';
          }
        } else if (memory) {
          try {
            remembered = await memory.render(record.peerId);
          } catch {
            remembered = '';
          }
        }
        const listing = await qqdpListing().catch(() => '');
        const text = [base, hint, remembered, listing].filter(Boolean).join('\n\n');
        if (!text) return assembled;
        const sections = [...(assembled.sections ?? []), { name: 'dsh-snowluma:scope-prompt', order: 90, text }];
        try {
          const roll = rollupFor(record.scope, record.peerId, record.peerId);
          const summary = roll.summaryText().trim();
          if (summary) sections.push({ name: 'dsh-snowluma:rollup-summary', order: 88, text: `【会话滚动摘要】\n${summary}` });
          if (brain) {
            const main = brain.mainContext().text;
            if (main) sections.push({ name: 'dsh-snowluma:brain-main', order: 89, text: main });
          }
          const recent = roll.recent(5);
          if (recent.length) {
            const raw = recent.map((e) => `${e.role === 'user' ? '对方' : '我'}：${e.text.replace(/\s+/g, ' ').slice(0, 200)}`).join('\n');
            sections.push({ name: 'dsh-snowluma:recent-raw', order: 92, text: `【最近 5 轮原文】\n${raw}` });
          }
        } catch {}
        return { ...assembled, sections };
      });
    } catch (error) {
      logger.warn(`注册 system-prompt 注入失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  ctx.effect(
    () => {
      try {
        bridge.startEviction();
        transport.start();
        // 从磁盘恢复已有会话的 rollup（重启后调度器也能看到）
        void (async () => {
          try {
            const files = await readdir(rollupDir).catch(() => [] as string[]);
            for (const name of files) {
              const m = /^原文-(.+)\.jsonl$/.exec(String(name));
              if (!m) continue;
              const key = m[1]!;
              if (!rollups.has(key)) rollups.set(key, new Rollup(rollupDir, key, key));
            }
            rollupDebug(`startup restored ${rollups.size} rollups`);
          } catch (e) { rollupDebug(`startup restore failed: ${e instanceof Error ? e.message : String(e)}`); }
        })();
        // 滚动摘要调度：每 60 秒检查一次阈值/手动标志
        rollupTimer = setInterval(() => {
          try {
            rollupDebug(`tick rollups=${rollups.size}`);
            const manualFlag = join(rollupDir, '.摘要请求');
            if (existsSync(manualFlag)) {
              for (const r of rollups.values()) r.requestManual();
              try { unlinkSync(manualFlag); } catch {}
              logger.info('滚动摘要：收到手动触发');
            }
            for (const [key, r] of rollups) {
              if (!r.needsSummary()) continue;
              void r
                .summarize(async (prompt) => {
                  const a = await askModel(prompt, 900);
                  return a || (await askModelHttp(prompt, 900));
                })
                .then((ok) => {
                  logger.info(ok ? `滚动摘要已更新：${key}` : `滚动摘要未生成（模型空返回）：${key}`);
                  if (ok && webRollupKeys.has(key) && brain) {
                    try {
                      const sm = r.summaryText().replace(/^#[^\n]*\n+/,'').replace(/\n+/g,' ').slice(0, 180);
                      if (sm) brain.write('fact', `网页聊天摘要：${sm}`, 'web');
                    } catch {}
                  }
                })
                .catch((e: unknown) => logger.warn(`滚动摘要失败 ${key}: ${e instanceof Error ? e.message : String(e)}`));
            }
          } catch (e) {
            logger.warn(`滚动摘要调度异常: ${e instanceof Error ? e.message : String(e)}`);
          }
        }, 60_000);
        rollupTimer.unref?.();
        if (config.qzoneEnabled && config.qzoneReplyEnabled) {
          // 启动 20 秒后先扫一次，之后按配置间隔轮询
          qzoneReplyTimer = setInterval(
            () => void runQzoneReplies(),
            Math.max(60_000, config.qzoneReplyIntervalMs),
          );
          qzoneReplyTimer.unref?.();
          setTimeout(() => void runQzoneReplies(), 20_000).unref?.();
          logger.info(`空间评论区互动已开启：每 ${Math.round(config.qzoneReplyIntervalMs / 60000)} 分钟扫一次`);
        }
        if (config.outreachEnabled) {
          // 启动后先等 30 秒再开始随机评估，避免和插件初始化抢资源
          scheduleOutreach(30_000);
          logger.info(
            `自发消息已开启：间隔 ${Math.round(config.outreachMinIntervalMs / 60000)}~${Math.round(
              config.outreachMaxIntervalMs / 60000,
            )} 分钟，每天最多 ${config.outreachDailyCap} 条，静默 ${config.outreachQuietStart}:00-${config.outreachQuietEnd}:00`,
          );
        }
        if (config.platformWatchEnabled) {
          platformWatchTimer = setInterval(
            () => void runPlatformWatch(),
            Math.max(60_000, config.platformWatchIntervalMs),
          );
          platformWatchTimer.unref?.();
          setTimeout(() => void runPlatformWatch(), 30_000).unref?.();
          logger.info(`平台巡看已开启：每 ${Math.round(config.platformWatchIntervalMs / 60_000)} 分钟检查一次微信/抖音`);
        }
        if (config.forgetEnabled) {
          forgetTimer = setInterval(() => void sweepFile(platformLogPath, Date.now(), forgetCfg), 30 * 60_000);
          forgetTimer.unref?.();
          setTimeout(() => void sweepFile(platformLogPath, Date.now(), forgetCfg), 60_000).unref?.();
          logger.info(`遗忘曲线已开启：半衰期 ${config.forgetHalfLifeDays} 天，阈值 ${config.forgetThreshold}，归档到 记忆/遗忘`);
        }
        if (memory) {
          scheduleDiary();
          logger.info(`记忆已启用：${config.diaryHour}:${String(config.diaryMinute).padStart(2, '0')} 自动写日记`);
        }
      } catch (error) {
        // 端口占用 / 非法 URL 之类：插件保持已加载但不可用，不阻塞宿主
        logger.error(`传输启动失败: ${error instanceof Error ? error.message : String(error)}`);
      }
      return async () => {
        if (outreachTimer) clearTimeout(outreachTimer);
        if (qzoneReplyTimer) clearInterval(qzoneReplyTimer);
        if (diaryTimer) clearTimeout(diaryTimer);
        if (platformWatchTimer) clearInterval(platformWatchTimer);
        if (forgetTimer) clearInterval(forgetTimer);
        if (rollupTimer) clearInterval(rollupTimer);
        await transport.stop();
        await bridge.shutdown();
      };
    },
    'dsh-snowluma.lifecycle',
  );

  logger.info(
    `插件已启动（mode=${config.mode}` +
      (config.mode === 'forward'
        ? ` url=${config.url}`
        : ` listen=${config.host}:${config.port}${config.path}`) +
      `，requireMention=${config.requireMention}）`,
  );
}

export { ConfigSchema };
export type { SnowLumaConfig };








