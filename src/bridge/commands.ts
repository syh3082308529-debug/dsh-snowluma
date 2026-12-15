/**
 * QQ 侧命令。
 *
 * 只提供自用场景真正用得上的几个：查看帮助、开新会话、看状态、打断当前轮、压缩上下文。
 * 命令一律走短回复，不进入 agent，避免污染模型上下文。
 */

/** 支持的命令。 */
export type CommandName = 'help' | 'new' | 'status' | 'stop' | 'compact' | 'qzone' | 'ls' | 'cat' | 'phone' | 'bind';

export interface ParsedCommand {
  name: CommandName;
  args: string;
}

const ALIASES: Record<string, CommandName> = {
  help: 'help',
  '?': 'help',
  h: 'help',
  new: 'new',
  reset: 'new',
  clear: 'new',
  status: 'status',
  st: 'status',
  stop: 'stop',
  cancel: 'stop',
  compact: 'compact',
  qz: 'qzone',
  qzone: 'qzone',
  空间: 'qzone',
  动态: 'qzone',
  ls: 'ls',
  列表: 'ls',
  列目录: 'ls',
  cat: 'cat',
  看: 'cat',
  读: 'cat',
  phone: 'phone',
  手机: 'phone',
  sj: 'phone',
  bind: 'bind',
  绑定: 'bind',
};

/**
 * 解析命令。
 *
 * 只有以 `prefix` 开头、且命令名在白名单内才算命令；
 * 其它以 `/` 开头的内容（例如用户问代码）原样交给 agent。
 */
export function parseCommand(text: string, prefix: string, enabled: boolean): ParsedCommand | undefined {
  if (!enabled) return undefined;
  const trimmed = text.trimStart();
  if (!prefix || !trimmed.startsWith(prefix)) return undefined;
  const body = trimmed.slice(prefix.length).trim();
  if (!body) return undefined;
  const [word, ...rest] = body.split(/\s+/);
  const name = ALIASES[(word ?? '').toLowerCase()];
  if (!name) return undefined;
  return { name, args: rest.join(' ').trim() };
}

/** 帮助文本。 */
export function renderHelp(prefix: string): string {
  return [
    'DeepSeek × QQ（SnowLuma 通道）',
    '',
    `私聊直接说话即可；群聊需要 @我 才响应。`,
    '',
    '可用命令：',
    `${prefix}help    查看帮助`,
    `${prefix}new     开一个新会话（清空上下文）`,
    `${prefix}status  查看当前会话状态`,
    `${prefix}stop    打断正在进行的回答`,
    `${prefix}compact 压缩上下文（历史较长时用）`,
    `${prefix}qz      查看你的 QQ 空间动态（含 tid）`,
    `${prefix}ls      列出 qqdp 里的文件（可带子目录）`,
    `${prefix}cat     查看 qqdp 里某个文件的内容`,
    `${prefix}手机    手机操作：状态 / 截图 / 打开 抖音 / 返回 / 主页 / 点 x y`,
    `${prefix}绑定    绑定账号：/绑定 <人名> <平台> <账号> [昵称]`,
  ].join('\n');
}

/** 空间动态摘要（给 /qz 用）。 */
export interface QzoneItem {
  tid?: string;
  content?: string;
  time?: number;
  comment_num?: number;
}

/** 渲染动态列表。 */
export function renderQzoneList(items: QzoneItem[]): string {
  if (items.length === 0) return '你的空间里还没有动态。';
  const lines = ['最近的空间动态：'];
  items.slice(0, 5).forEach((item, index) => {
    const tid = (item.tid ?? '').slice(0, 8);
    const when = item.time ? new Date(item.time * 1000).toLocaleString('zh-CN') : '';
    const text = (item.content ?? '').replace(/\s+/g, ' ').slice(0, 60);
    lines.push(`${index + 1}. [${tid}] ${text}`);
    lines.push(`   ${when}${typeof item.comment_num === 'number' ? ` · ${item.comment_num} 条评论` : ''}`);
  });
  lines.push('', '让对方点赞/评论：写 [qzone_like:tid] 或 [qzone_comment:tid|内容]；用 last 表示最新一条。');
  return lines.join('\n');
}

export interface StatusSnapshot {
  active: boolean;
  sessionId?: string;
  provider?: string;
  model?: string;
  preset?: string;
  messageCount: number;
  lastActivity?: number;
}

/** 状态文本。 */
export function renderStatus(snapshot: StatusSnapshot): string {
  if (!snapshot.active) {
    return '当前没有活动会话。发一条消息就会新建。';
  }
  const lines = [
    `会话：${snapshot.sessionId ?? '未知'}`,
    `模型：${snapshot.provider && snapshot.model ? `${snapshot.provider}/${snapshot.model}` : '继承宿主默认'}`,
  ];
  if (snapshot.preset) lines.push(`Preset：${snapshot.preset}`);
  lines.push(`消息数：${snapshot.messageCount}`);
  if (snapshot.lastActivity) {
    lines.push(`最后活动：${new Date(snapshot.lastActivity).toLocaleString('zh-CN')}`);
  }
  return lines.join('\n');
}


