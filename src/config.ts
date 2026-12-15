/**
 * dsh-snowluma 插件配置。
 *
 * 传输侧对应 SnowLuma 的 OneBot v11 适配器（见 README 的「SnowLuma 侧配置」）：
 * - forward：本插件作为 WS 客户端连 SnowLuma 的 `networks.wsServers`（默认 3001）。
 * - reverse：本插件自己开 WS 服务端，SnowLuma 用 `networks.wsClients` 连进来。
 */
import Schema from '@deepseek-ai/schemastery';

/** 私聊/群聊访问模式。 */
export type AccessMode = 'open' | 'allowlist' | 'disabled';

/** 传输模式。 */
export type TransportMode = 'forward' | 'reverse';

/** 解析后的插件配置（DSH 在加载时用 Schema 校验并补默认值）。 */
export interface SnowLumaConfig {
  /** forward=插件主动连 SnowLuma；reverse=SnowLuma 主动连插件。 */
  mode: TransportMode;
  /** forward 模式下的 SnowLuma WS 地址（wsServers）。 */
  url: string;
  /** reverse 模式下的监听地址。 */
  host: string;
  /** reverse 模式下的监听端口。 */
  port: number;
  /** reverse 模式下的升级路径。 */
  path: string;
  /** OneBot access token；为空则走环境变量 SNOWLUMA_ACCESS_TOKEN / ONEBOT_ACCESS_TOKEN。 */
  accessToken: string;
  /** forward 模式重连间隔（毫秒）。 */
  reconnectIntervalMs: number;
  /** OneBot action 调用超时（毫秒）。 */
  actionTimeoutMs: number;

  /** 显式指定 provider（留空继承宿主默认模型路由）。 */
  provider: string;
  /** 显式指定 model。 */
  model: string;
  /** Agent preset id（留空用宿主默认 preset）。 */
  preset: string;
  /** Agent 工作目录（留空用宿主当前目录）。 */
  cwd: string;

  /** 群聊是否必须 @ 机器人才响应。 */
  requireMention: boolean;
  /** 单条 QQ 消息的最大字符数，超出自动分段。 */
  textChunkLimit: number;
  /** 单轮处理超时（毫秒），超时打断本轮，防止一条消息卡死整个会话。0=不限制。 */
  processingTimeoutMs: number;
  /** 会话闲置回收时间（毫秒），0 表示不回收。 */
  sessionIdleTimeout: number;
  /** 每个会话允许排队的最大消息数。 */
  maxQueue: number;
  /** 群聊上下文缓冲条数（只用于被 @ 那一轮的上下文补充）。 */
  historyLimit: number;
  /** 群聊主动接话：是否启用（不 @ 也可能回）。 */
  proactiveEnabled: boolean;
  /** 主动接话概率（0~1）。 */
  proactiveChance: number;
  /** 两次主动接话的最小间隔（毫秒）。 */
  proactiveCooldownMs: number;
  /** 少于这个字数的群消息不主动接（有图片不受限）。 */
  proactiveMinChars: number;
  /** 命中关键词一定接话（例如机器人昵称）。 */
  proactiveKeywords: string[];
  /** 私聊/群聊互相关联：回复时带出另一侧最近的聊天记录。 */
  crossChatEnabled: boolean;
  /** 每次注入另一侧聊天记录的条数上限。 */
  crossChatLimit: number;
  /** 跨会话记录的有效期（毫秒）。 */
  crossChatWindowMs: number;
  /** 跨会话记录的内存容量（条）。 */
  crossChatCapacity: number;
  /** 图片理解：把 QQ 图片下载后作为图片附件交给模型。 */
  visionEnabled: boolean;
  /** 单条消息最多附带几张图。 */
  visionMaxImages: number;
  /** 图片大小上限（字节）。 */
  visionMaxBytes: number;
  /** 聊到头像/长相时附上 QQ 头像图。 */
  avatarEnabled: boolean;
  /** 头像尺寸（40/100/140/240/640）。 */
  avatarSize: number;
  /** 识图缓存：先把图存到 qqdp\识图，识别完再删，只留元信息。 */
  visionCacheEnabled: boolean;
  /** 识图缓存目录，留空用桌面 qqdp\识图。 */
  visionCacheDir: string;
  /** 允许读 qqdp 里的文本文件（消息里点名文件时自动附内容；/ls /cat 命令）。 */
  fileReadEnabled: boolean;
  /** 自动附带文件内容的最大字符数。 */
  fileReadMaxChars: number;
  /** 识图服务：图片先转成文字描述（纯文本模型靠它看图）。 */
  captionEnabled: boolean;
  /** 识图服务地址。 */
  captionApiBase: string;
  /** 每张图的描述最多多少字。 */
  captionMaxChars: number;
  /** 是否允许发表情包（模型写 [sticker:名字] 触发）。 */
  stickersEnabled: boolean;
  /** 额外的表情包目录（文件名即名字，可放自己的图）。 */
  stickersDir: string;
  /** 单条回复最多发几张表情包。 */
  stickersMaxPerMessage: number;
  /** 抓取别人发的图当表情包。 */
  grabEnabled: boolean;
  /** 抓图存放目录（留空用 ~/.dsh-snowluma/stickers-grab）。 */
  grabDir: string;
  /** `[sticker:last]` 的有效期（毫秒）。 */
  grabTtlMs: number;
  /** 是否允许发语音（回复里写 [voice:文本]）。 */
  voiceEnabled: boolean;
  /** 语音后端：sapi=Windows 自带；edge=微软在线语音；http=OpenAI 兼容 /audio/speech。 */
  voiceProvider: 'sapi' | 'edge' | 'http' | 'baidu' | 'gptsovits';
  /** sapi 音色名。 */
  voiceName: string;
  /** http 后端基址。 */
  voiceApiBase: string;
  /** http 后端 API Key。 */
  voiceApiKey: string;
  /** http 后端模型 id。 */
  voiceApiModel: string;
  /** http 后端音色 id。 */
  voiceApiVoice: string;
  /** 单条语音最大字符数。 */
  voiceMaxChars: number;
  /** gptsovits 参考音频路径。 */
  voiceRefAudio: string;
  /** gptsovits 参考音频文本。 */
  voiceRefText: string;
  /** gptsovits 语言。 */
  voiceRefLang: string;
  voiceRate: string;
  voicePitch: string;
  /** 允许发 QQ 空间动态（回复里写 [qzone:内容]）。 */
  qzoneEnabled: boolean;
  /** 两条动态之间的最小间隔（毫秒）。 */
  qzoneCooldownMs: number;
  /** 自发消息：会不会自己找人聊天/在群里说话。 */
  phoneChatEnabled: boolean;
  phoneChatBase: string;
  outreachEnabled: boolean;
  /** 自发消息最小间隔（毫秒）。 */
  outreachMinIntervalMs: number;
  /** 自发消息最大间隔（毫秒）。 */
  outreachMaxIntervalMs: number;
  /** 每天最多主动发几条。 */
  outreachDailyCap: number;
  /** 静默起始小时（0-23，含）。 */
  outreachQuietStart: number;
  /** 静默结束小时（0-23，不含）。 */
  outreachQuietEnd: number;
  /** 可以主动私聊的好友 QQ。 */
  outreachFriends: string[];
  /** 可以主动说话的群号。 */
  outreachGroups: string[];
  /** 同一对象两次主动消息的最小间隔（毫秒）。 */
  outreachTargetCooldownMs: number;
  /** 主动消息走真实会话（assistant 回复），而不是直接调模型。 */
  outreachViaSession: boolean;
  /** 空间评论区互动：自动回别人在你说说下的评论。 */
  qzoneReplyEnabled: boolean;
  /** 轮询空间评论的间隔（毫秒）。 */
  qzoneReplyIntervalMs: number;
  /** 每轮最多回几条评论。 */
  qzoneReplyMaxPerCycle: number;
  /** 记忆系统：把长期记忆/人物卡/日记注入 prompt，并允许写记忆。 */
  memoryBrain: boolean;
  memoryDbPath: string;
  memoryEnabled: boolean;
  /** 把手机操作注册成 agent 工具（模型可自己调用）。 */
  phoneToolEnabled: boolean;
  /** 允许用手机命令的主人 QQ 号；留空则手机命令对所有人关闭。 */
  phoneOwner: string;
  /** 定时巡看：屏幕停在微信/抖音时自动截图记进平台见闻。 */
  platformWatchEnabled: boolean;
  /** 巡看间隔（毫秒）。 */
  platformWatchIntervalMs: number;
  /** 记忆目录（facts.md / people/ / promises.md），留空用桌面 qqdp。 */
  memoryDir: string;
  forgetEnabled: boolean;
  /** 是否允许截图走云视觉（默认关，只读文字/OCR）。 */
  visionScreensEnabled: boolean;
  /** 每日视觉 token 预算，超了自动降级为只听音频/只读文字。 */
  visionBudgetDaily: number;
  /** 是否记录每项开销到 cost.log。 */
  costLogEnabled: boolean;
  doubaoDailyCap: number;
  doubaoRestrictedCap: number;
  doubaoMinIntervalMs: number;
  doubaoSameVideoMs: number;
  doubaoPollMinMs: number;
  doubaoPollMaxMs: number;
  doubaoSlowAfterMs: number;
  doubaoTimeoutMs: number;
  doubaoReturnMinMs: number;
  doubaoReturnMaxMs: number;
  forgetHalfLifeDays: number;
  forgetThreshold: number;
  forgetMaxActive: number;
  /** 日记目录，留空用桌面 qqdp\日记。 */
  diaryDir: string;
  /** 每天自动写日记的小时（0-23）。 */
  diaryHour: number;
  /** 自动写日记的分钟（0-59）。 */
  diaryMinute: number;
  /** 群聊额外 system prompt。 */
  groupPrompt: string;
  /** 私聊额外 system prompt。 */
  directPrompt: string;

  /** 命令前缀。 */
  commandPrefix: string;
  /** 是否允许 QQ 侧使用管理命令（/new /compact /stop）。 */
  commandsEnabled: boolean;

  /** 访问控制。 */
  access: {
    c2cMode: AccessMode;
    c2cAllow: string[];
    groupMode: AccessMode;
    groupAllow: string[];
  };

  /** 调试日志（打印原始 OneBot 事件）。 */
  debug: boolean;
}

/**
 * 配置 Schema。
 *
 * 注意：`accessToken` 支持填环境变量名之外的中转方式——建议在 cordis.patch.yml 里写
 * `${SNOWLUMA_ACCESS_TOKEN}` 由宿主做环境变量插值，或干脆留空由插件读取同名环境变量。
 */
export const ConfigSchema = Schema.object({
  mode: Schema.union(['forward', 'reverse']).default('forward').description('传输模式：forward=插件连 SnowLuma，reverse=SnowLuma 连插件'),
  url: Schema.string().default('ws://127.0.0.1:3001').description('forward 模式下 SnowLuma wsServers 地址'),
  host: Schema.string().default('127.0.0.1').description('reverse 模式监听地址'),
  port: Schema.number().default(6700).description('reverse 模式监听端口'),
  path: Schema.string().default('/onebot/v11/ws').description('reverse 模式 WebSocket 升级路径'),
  accessToken: Schema.string().default('').description('OneBot access token，留空读环境变量 SNOWLUMA_ACCESS_TOKEN'),
  reconnectIntervalMs: Schema.number().default(3000).description('forward 重连间隔(ms)'),
  actionTimeoutMs: Schema.number().default(15000).description('OneBot action 超时(ms)'),

  provider: Schema.string().default('').description('LLM provider（留空继承宿主默认）'),
  model: Schema.string().default('').description('模型 id（留空继承宿主默认）'),
  preset: Schema.string().default('').description('Agent preset id（留空用宿主默认）'),
  cwd: Schema.string().default('').description('Agent 工作目录（留空用宿主当前目录）'),

  requireMention: Schema.boolean().default(true).description('群聊是否必须 @ 才响应'),
  textChunkLimit: Schema.number().default(1500).description('单条 QQ 消息最大字符数'),
  processingTimeoutMs: Schema.number().default(30 * 60 * 1000).description('单轮处理超时(ms)，超时打断，0=不限制'),
  sessionIdleTimeout: Schema.number().default(30 * 60 * 1000).description('会话闲置回收(ms)，0=不回收'),
  maxQueue: Schema.number().default(10).description('单会话排队上限'),
  historyLimit: Schema.number().default(10).description('群聊上下文缓冲条数'),
  proactiveEnabled: Schema.boolean().default(false).description('群聊主动接话：不需要 @ 也可能回'),
  proactiveChance: Schema.number().default(0.35).description('主动接话概率 0~1'),
  proactiveCooldownMs: Schema.number().default(60 * 1000).description('两次主动接话最小间隔(ms)'),
  proactiveMinChars: Schema.number().default(2).description('少于该字数的群消息不主动接'),
  proactiveKeywords: Schema.array(Schema.string()).default([]).description('命中关键词必定接话'),
  crossChatEnabled: Schema.boolean().default(false).description('私聊/群聊互相关联：回复时带出另一侧聊天记录'),
  crossChatLimit: Schema.number().default(8).description('注入另一侧记录的条数上限'),
  crossChatWindowMs: Schema.number().default(30 * 60 * 1000).description('跨会话记录有效期(ms)'),
  crossChatCapacity: Schema.number().default(200).description('跨会话记录内存容量(条)'),
  visionEnabled: Schema.boolean().default(true).description('图片理解：下载 QQ 图片并作为图片附件交给模型'),
  visionMaxImages: Schema.number().default(2).description('单条消息最多附带几张图'),
  visionMaxBytes: Schema.number().default(8 * 1024 * 1024).description('单张图片大小上限(字节)'),
  avatarEnabled: Schema.boolean().default(true).description('聊到头像/长相时附上对方 QQ 头像图'),
  avatarSize: Schema.number().default(640).description('头像尺寸（40/100/140/240/640）'),
  visionCacheEnabled: Schema.boolean().default(true).description('识图缓存：先落盘到 qqdp\\识图，识别完删图只留元信息'),
  visionCacheDir: Schema.string().default('').description('识图缓存目录，留空=桌面\\qqdp\\识图'),
  fileReadEnabled: Schema.boolean().default(true).description('允许读 qqdp 文本文件（消息点名文件自动附内容；/ls /cat）'),
  fileReadMaxChars: Schema.number().default(4000).description('自动附带文件内容的最大字符数'),
  captionEnabled: Schema.boolean().default(true).description('识图服务：图片转文字描述（纯文本模型的看图方式）'),
  captionApiBase: Schema.string().default('http://127.0.0.1:9881').description('本地识图服务地址'),
  captionMaxChars: Schema.number().default(160).description('单张图描述最大字数'),
  stickersEnabled: Schema.boolean().default(true).description('允许发表情包（回复里写 [sticker:名字]）'),
  stickersDir: Schema.string().default('').description('额外表情包目录（文件名即名字）'),
  stickersMaxPerMessage: Schema.number().default(1).description('单条回复最多发几张表情包'),
  grabEnabled: Schema.boolean().default(true).description('抓取别人发的图当表情包（可用 [sticker:last] 回发）'),
  grabDir: Schema.string().default('').description('抓图目录，留空用 ~/.dsh-snowluma/stickers-grab'),
  grabTtlMs: Schema.number().default(30 * 60 * 1000).description('[sticker:last] 有效期(ms)'),
  voiceEnabled: Schema.boolean().default(true).description('允许发语音（回复里写 [voice:文本]）'),
  voiceProvider: Schema.union(['baidu', 'gptsovits', 'edge', 'sapi', 'http']).default('baidu').description('语音后端：baidu=百度TTS(免key)，gptsovits=本地克隆，edge=微软在线，sapi=Windows自带，http=OpenAI兼容'),
  voiceName: Schema.string().default('zh-CN-XiaoyiNeural').description('音色：edge 用语音名（如 zh-CN-XiaoyiNeural），sapi 用完整名'),
  voiceApiBase: Schema.string().default('').description('http 后端基址（如 https://api.openai.com/v1）'),
  voiceApiKey: Schema.string().default('').description('http 后端 API Key'),
  voiceApiModel: Schema.string().default('tts-1').description('http 后端模型 id'),
  voiceApiVoice: Schema.string().default('alloy').description('http 后端音色 id'),
  voiceMaxChars: Schema.number().default(100).description('单条语音最大字符数'),
  voiceRefAudio: Schema.string().default('').description('gptsovits 参考音频路径（3~10 秒干净人声）'),
  voiceRefText: Schema.string().default('').description('gptsovits 参考音频对应的文本'),
  voiceRefLang: Schema.string().default('zh').description('gptsovits 语言（zh/en/ja/ko/yue）'),
  voiceRate: Schema.string().default('+0%').description('edge 语速，如 +15%'),
  voicePitch: Schema.string().default('+0Hz').description('edge 音高，如 -2Hz'),
  qzoneEnabled: Schema.boolean().default(true).description('允许发 QQ 空间动态（回复里写 [qzone:内容]）'),
  qzoneCooldownMs: Schema.number().default(30 * 60 * 1000).description('两条动态最小间隔(ms)'),
  phoneChatEnabled: Schema.boolean().default(false).description('手机官方QQ通道：无障碍/通知收消息，控件树发送'),
  phoneChatBase: Schema.string().default('http://127.0.0.1:8766').description('手机桥 HTTP 地址'),
  outreachEnabled: Schema.boolean().default(false).description('自发消息：按随机间隔自己找好友/群说话'),
  outreachMinIntervalMs: Schema.number().default(30 * 60 * 1000).description('自发消息最小间隔(ms)'),
  outreachMaxIntervalMs: Schema.number().default(120 * 60 * 1000).description('自发消息最大间隔(ms)'),
  outreachDailyCap: Schema.number().default(6).description('每天最多主动发几条'),
  outreachQuietStart: Schema.number().default(0).description('静默起始小时（0-23）'),
  outreachQuietEnd: Schema.number().default(8).description('静默结束小时（0-23）'),
  outreachFriends: Schema.array(Schema.string()).default([]).description('可主动私聊的好友 QQ'),
  outreachGroups: Schema.array(Schema.string()).default([]).description('可主动说话的群号'),
  outreachTargetCooldownMs: Schema.number().default(6 * 60 * 60 * 1000).description('同一对象冷却(ms)'),
  outreachViaSession: Schema.boolean().default(true).description('主动消息走真实会话（assistant 回复，可被上下文记住）'),
  qzoneReplyEnabled: Schema.boolean().default(true).description('空间评论区互动：自动回说说下的新评论'),
  qzoneReplyIntervalMs: Schema.number().default(10 * 60 * 1000).description('轮询空间评论间隔(ms)'),
  qzoneReplyMaxPerCycle: Schema.number().default(2).description('每轮最多回几条评论'),
  memoryBrain: Schema.boolean().default(true).description('记忆走 SQLite 三表（脑内星图即数据源）'),
  memoryDbPath: Schema.string().default('').description('记忆库路径（空=记忆目录下 记忆库.db）'),
  memoryEnabled: Schema.boolean().default(true).description('记忆系统：注入长期记忆/人物卡/日记，支持 [记:][人物:][承诺:][日记:]'),
  phoneToolEnabled: Schema.boolean().default(false).description('注册 phone 工具：模型可自己操作手机（任意说法）'),
  phoneOwner: Schema.string().default('').description('允许使用手机命令的主人 QQ 号（留空=关闭 /手机 指令）'),
  platformWatchEnabled: Schema.boolean().default(true).description('定时巡看：微信/抖音前台时自动截图记进平台见闻'),
  platformWatchIntervalMs: Schema.number().default(600_000).description('巡看间隔（毫秒），默认 10 分钟'),
  memoryDir: Schema.string().default('').description('记忆目录，留空=桌面\\qqdp\\记忆'),
  forgetEnabled: Schema.boolean().default(true).description('遗忘曲线：弱记忆归档成本地文本，不占上下文'),
  visionScreensEnabled: Schema.boolean().default(false).description('允许截图走云视觉（默认关，能读文字就不看画面）'),
  visionBudgetDaily: Schema.number().default(200000).description('每日视觉 token 预算，超了自动降级'),
  costLogEnabled: Schema.boolean().default(true).description('把每项开销记进 plugin-state/cost.log'),
  doubaoDailyCap: Schema.number().default(15).description('豆包 @ 单日上限'),
  doubaoRestrictedCap: Schema.number().default(10).description('账号受限时的单日上限'),
  doubaoMinIntervalMs: Schema.number().default(180000).description('两次 @ 最小间隔(ms)'),
  doubaoSameVideoMs: Schema.number().default(1800000).description('同一视频重复提问冷却(ms)'),
  doubaoPollMinMs: Schema.number().default(20000).description('轮询评论区最短间隔(ms)'),
  doubaoPollMaxMs: Schema.number().default(30000).description('轮询评论区最长间隔(ms)'),
  doubaoSlowAfterMs: Schema.number().default(90000).description('多久没回复标记为慢(ms)'),
  doubaoTimeoutMs: Schema.number().default(180000).description('总超时(ms)'),
  doubaoReturnMinMs: Schema.number().default(8000).description('取到回复后随机等待下限(ms)'),
  doubaoReturnMaxMs: Schema.number().default(20000).description('取到回复后随机等待上限(ms)'),
  forgetHalfLifeDays: Schema.number().default(7).description('遗忘半衰期（天）'),
  forgetThreshold: Schema.number().default(0.22).description('强度低于此值归档'),
  forgetMaxActive: Schema.number().default(300).description('活跃记忆最多保留行数'),
  diaryDir: Schema.string().default('').description('日记目录，留空=桌面\\qqdp\\日记'),
  diaryHour: Schema.number().default(23).description('每天自动写日记的小时'),
  diaryMinute: Schema.number().default(50).description('每天自动写日记的分钟'),
  groupPrompt: Schema.string().default('').description('群聊额外 system prompt'),
  directPrompt: Schema.string().default('').description('私聊额外 system prompt'),

  commandPrefix: Schema.string().default('/').description('命令前缀'),
  commandsEnabled: Schema.boolean().default(true).description('是否允许 QQ 侧使用命令'),

  access: Schema.object({
    c2cMode: Schema.union(['open', 'allowlist', 'disabled']).default('open').description('私聊访问模式'),
    c2cAllow: Schema.array(Schema.string()).default([]).description('私聊白名单（QQ 号）'),
    groupMode: Schema.union(['open', 'allowlist', 'disabled']).default('open').description('群聊访问模式'),
    groupAllow: Schema.array(Schema.string()).default([]).description('群聊白名单（群号）'),
  })
    .default({ c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] })
    .description('访问控制'),

  debug: Schema.boolean().default(false).description('调试日志'),
}) as unknown as Schema<SnowLumaConfig>;

