/**
 * OneBot v11 协议子集（只覆盖本插件用到的部分）。
 *
 * 事件来源：SnowLuma 的 OneBot 适配器（`networks.wsServers` / `wsClients`）。
 * 字段命名保持 OneBot v11 原样，方便直接对照协议文档排障。
 */

/** 消息段（数组格式）。 */
export type MessageSegment =
  | { type: 'text'; data: { text: string } }
  | { type: 'at'; data: { qq: string | number; name?: string } }
  | { type: 'image'; data: { file?: string; url?: string; summary?: string } }
  | { type: 'reply'; data: { id: string | number } }
  | { type: 'face'; data: { id: string | number } }
  | { type: string; data: Record<string, unknown> };

/** `message` 字段：取决于适配器 `messageFormat`（array / string）。 */
export type MessageContent = string | MessageSegment[];

/** 消息发送者。 */
export interface MessageSender {
  user_id?: number;
  nickname?: string;
  card?: string;
  role?: string;
}

/** 所有消息事件的公共字段。 */
export interface MessageEventBase {
  post_type: 'message';
  time: number;
  self_id: number;
  message_id: number;
  message: MessageContent;
  raw_message?: string;
  user_id: number;
  sender?: MessageSender;
  sub_type?: string;
  font?: number;
}

/** 私聊消息事件。 */
export interface PrivateMessageEvent extends MessageEventBase {
  message_type: 'private';
  sub_type?: 'friend' | 'group' | 'other' | string;
}

/** 群聊消息事件。 */
export interface GroupMessageEvent extends MessageEventBase {
  message_type: 'group';
  group_id: number;
  sub_type?: 'normal' | 'anonymous' | string;
}

/** 本插件关心的事件联合。 */
export type IncomingMessageEvent = PrivateMessageEvent | GroupMessageEvent;

/** 元事件（heartbeat / lifecycle）——只用来学习 self_id。 */
export interface MetaEvent {
  post_type: 'meta_event';
  time: number;
  self_id: number;
  meta_event_type: 'lifecycle' | 'heartbeat' | string;
}

/** 其它事件（notice / request / message_sent 等），本插件默认忽略。 */
export interface OtherEvent {
  post_type: string;
  time?: number;
  self_id?: number;
}

/** 任意 OneBot 事件。 */
export type OneBotEvent = IncomingMessageEvent | MetaEvent | OtherEvent;

/** action 调用响应。 */
export interface ActionResponse {
  status: 'ok' | 'failed' | string;
  retcode: number;
  data?: unknown;
  msg?: string;
  wording?: string;
  echo?: string | number;
}

/** `get_login_info` 返回。 */
export interface LoginInfo {
  user_id: number;
  nickname?: string;
}

/** 判断是否为本插件要处理的消息事件。 */
export function isIncomingMessageEvent(event: OneBotEvent): event is IncomingMessageEvent {
  return (
    event.post_type === 'message' &&
    ((event as IncomingMessageEvent).message_type === 'private' ||
      (event as IncomingMessageEvent).message_type === 'group')
  );
}

/** 判断是否为 action 响应（有 echo 且没有 post_type）。 */
export function isActionResponse(value: unknown): value is ActionResponse {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if ('post_type' in record) return false;
  return 'echo' in record || 'retcode' in record || 'status' in record;
}
