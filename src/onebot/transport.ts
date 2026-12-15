/**
 * OneBot v11 传输层。
 *
 * 两种模式：
 * - forward：插件作 WS 客户端，连 SnowLuma 的 `networks.wsServers`（默认 ws://127.0.0.1:3001）。
 * - reverse：插件作 WS 服务端，SnowLuma 用 `networks.wsClients` 连进来。
 *
 * 只做三件事：收发 JSON、按 echo 关联 action 响应、断线重连/鉴权。
 * 业务语义（发什么消息、怎么回复）由 bridge 层负责。
 */
import { EventEmitter } from 'node:events';
import { WebSocket, WebSocketServer, type WebSocketServer as WSServer } from 'ws';
import type { IncomingHttpHeaders } from 'node:http';
import type { PluginLogger } from '../logger.js';
import { isActionResponse, type ActionResponse, type LoginInfo, type OneBotEvent } from './types.js';

/** 传输配置。 */
export interface TransportOptions {
  mode: 'forward' | 'reverse';
  url: string;
  host: string;
  port: number;
  path: string;
  accessToken: string;
  reconnectIntervalMs: number;
  actionTimeoutMs: number;
  logger: Required<PluginLogger>;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/** 等待中的 action 响应上限，防止异常情况下无限堆积。 */
const MAX_PENDING = 64;

/** 把 access_token 拼进 URL（OneBot 兼容写法之一）。 */
function withAccessToken(url: string, token: string): string {
  if (!token) return url;
  try {
    const parsed = new URL(url);
    if (!parsed.searchParams.has('access_token')) parsed.searchParams.set('access_token', token);
    return parsed.toString();
  } catch {
    return url;
  }
}

/** 从升级请求里取 token（Bearer / Token / query）。 */
function extractToken(headers: IncomingHttpHeaders, url: string | undefined): string | undefined {
  const authorization = headers['authorization'];
  const rawHeader = Array.isArray(authorization) ? authorization[0] : authorization;
  if (rawHeader) {
    const match = /^(?:Bearer|Token)\s+(.+)$/i.exec(rawHeader.trim());
    if (match?.[1]) return match[1].trim();
  }
  if (url) {
    try {
      const parsed = new URL(url, 'http://localhost');
      const token = parsed.searchParams.get('access_token');
      if (token) return token;
    } catch {
      /* 忽略非法 URL */
    }
  }
  return undefined;
}

/**
 * OneBot 连接。
 *
 * 事件：
 * - `connected`  (selfId?: number) 连接可用
 * - `disconnected` ()              连接断开（仅 forward 会自动重连）
 * - `event`     (event: OneBotEvent) 收到 OneBot 事件
 * - `error`     (message: string)   连接级错误（不致命）
 */
export class OneBotTransport extends EventEmitter {
  private readonly options: TransportOptions;
  private socket: WebSocket | null = null;
  private server: WSServer | null = null;
  private readonly pending = new Map<number, PendingCall>();
  private echoSeq = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private selfIdValue: number | undefined;
  /** 连续重连失败次数：只在前几次和每 10 次打一条 warn，避免刷屏。 */
  private reconnectFailures = 0;

  constructor(options: TransportOptions) {
    super();
    this.options = options;
  }

  /** 当前连上的机器人 QQ 号（连接后通过 get_login_info 获取）。 */
  get selfId(): number | undefined {
    return this.selfIdValue;
  }

  /** 是否有可用连接。 */
  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  /** 启动传输（reverse 模式会开始监听）。 */
  start(): void {
    this.stopped = false;
    if (this.options.mode === 'reverse') this.startServer();
    else this.connectForward();
  }

  /** 关闭传输并拒绝所有未完成的 action 调用。 */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const [echo, call] of this.pending) {
      clearTimeout(call.timer);
      call.reject(new Error('传输已关闭'));
      this.pending.delete(echo);
    }
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const socket = this.socket;
    this.socket = null;
    if (socket) socket.close();
  }

  /** 调用一个 OneBot action。 */
  async call<T = unknown>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error(`OneBot 未连接，无法调用 ${action}`);
    }
    if (this.pending.size >= MAX_PENDING) {
      throw new Error(`OneBot 等待中的调用过多（${this.pending.size}），丢弃 ${action}`);
    }
    const echo = ++this.echoSeq;
    const response = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        reject(new Error(`OneBot action 超时: ${action}`));
      }, this.options.actionTimeoutMs);
      this.pending.set(echo, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
    });
    socket.send(JSON.stringify({ action, params, echo }));
    return response;
  }

  // ── 连接建立 ────────────────────────────────────────────────

  private startServer(): void {
    const { host, port, path } = this.options;
    const server = new WebSocketServer({ host, port, path });
    this.server = server;
    server.on('connection', (socket, request) => {
      if (!this.authorize(request.headers, request.url)) {
        this.options.logger.warn('reverse 连接鉴权失败，已拒绝');
        socket.close(1008, 'unauthorized');
        return;
      }
      this.adopt(socket, 'reverse');
    });
    server.on('listening', () => {
      this.options.logger.info(`OneBot reverse 服务已监听 ws://${host}:${port}${path}`);
    });
    server.on('error', (error: Error) => {
      this.options.logger.error(`OneBot reverse 服务错误: ${error.message}`);
      this.emit('error', error.message);
    });
  }

  private authorize(headers: IncomingHttpHeaders, url: string | undefined): boolean {
    const expected = this.options.accessToken;
    if (!expected) {
      this.options.logger.warn('未配置 accessToken，reverse 模式接受任意连接（建议配置）');
      return true;
    }
    return extractToken(headers, url) === expected;
  }

  private connectForward(): void {
    if (this.stopped) return;
    const token = this.options.accessToken;
    const url = withAccessToken(this.options.url, token);
    const socket = new WebSocket(url, {
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
    socket.on('open', () => this.adopt(socket, 'forward'));
    socket.on('close', () => {
      if (this.socket === socket) {
        this.socket = null;
        this.selfIdValue = undefined;
        this.emit('disconnected');
      }
      this.scheduleReconnect();
    });
    socket.on('error', (error: Error) => {
      this.reconnectFailures += 1;
      const detail = `OneBot forward 连接错误（第 ${this.reconnectFailures} 次）: ${error.message}`;
      // 前 3 次给 warn（大概率是配置没对），之后降级到 debug，避免长时间空转刷屏
      if (this.reconnectFailures <= 3) this.options.logger.warn(detail);
      else this.options.logger.debug(detail);
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.options.mode !== 'forward' || this.reconnectTimer) return;
    const delay = Math.max(1000, this.options.reconnectIntervalMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectForward();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private adopt(socket: WebSocket, where: 'forward' | 'reverse'): void {
    const previous = this.socket;
    this.socket = socket;
    this.reconnectFailures = 0;
    if (previous && previous !== socket && previous.readyState === WebSocket.OPEN) {
      previous.close();
    }
    this.options.logger.info(`OneBot ${where} 已连接`);
    socket.on('message', (data) => this.handleRaw(data.toString()));
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.selfIdValue = undefined;
      this.emit('disconnected');
      if (where === 'forward') this.scheduleReconnect();
    });
    socket.on('error', (error: Error) => {
      this.options.logger.warn(`OneBot 连接错误: ${error.message}`);
    });
    void this.refreshSelfId();
  }

  private async refreshSelfId(): Promise<void> {
    try {
      const info = await this.call<LoginInfo>('get_login_info');
      if (info && typeof info.user_id === 'number') {
        this.selfIdValue = info.user_id;
        this.options.logger.info(`已登录 QQ: ${info.user_id}${info.nickname ? ` (${info.nickname})` : ''}`);
      }
    } catch (error) {
      this.options.logger.warn(`get_login_info 失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.emit('connected', this.selfIdValue);
  }

  // ── 报文处理 ────────────────────────────────────────────────

  private handleRaw(raw: string): void {
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      this.options.logger.warn(`无法解析 OneBot 报文: ${raw.slice(0, 200)}`);
      return;
    }

    if (isActionResponse(payload)) {
      this.handleResponse(payload);
      return;
    }

    const event = payload as OneBotEvent;
    if (event.post_type === 'meta_event') {
      if (typeof event.self_id === 'number') this.selfIdValue = event.self_id;
      return;
    }
    if (this.options.logger.debug && event.post_type) {
      this.options.logger.debug(`← ${event.post_type}: ${raw.slice(0, 400)}`);
    }
    this.emit('event', event);
  }

  private handleResponse(response: ActionResponse): void {
    const echo = typeof response.echo === 'number' ? response.echo : Number(response.echo);
    const call = Number.isFinite(echo) ? this.pending.get(echo) : undefined;
    if (!call) return;
    this.pending.delete(echo);
    clearTimeout(call.timer);
    if (response.status === 'ok' || response.retcode === 0) {
      call.resolve(response.data);
      return;
    }
    const detail = response.wording || response.msg || `retcode=${response.retcode}`;
    call.reject(new Error(`OneBot action 失败: ${detail}`));
  }
}

/** 便于测试：导出连接辅助函数。 */
export const __internals = { withAccessToken, extractToken };
