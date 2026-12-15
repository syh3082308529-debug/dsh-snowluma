# dsh-snowluma

把**个人 QQ** 接入 **DeepSeek Harness（DSH）** 的通道插件。

- QQ 侧：SnowLuma 负责登录个人 QQ（QQ 客户端 hook），并把原生会话转成 **OneBot v11**。
- DSH 侧：本插件是 OneBot v11 客户端，把私聊 / 群 @ 消息送进 DSH Agent，DeepSeek 的回复再经 OneBot 发回 QQ。
- 插件里没有任何 QQ 协议实现，也不保存 QQ 密码；掉线、扫码、多账号都由 SnowLuma 管理。

```
QQ 客户端(本机登录) ── SnowLuma(hook) ──OneBot v11 WS──> dsh-snowluma ──> DSH Agent ──> DeepSeek
                                                              ▲
                                                    DSH 桌面端 / CLI 进程内
```

## 能力

| 能力 | 说明 |
| --- | --- |
| 私聊 | 直接对话，一个 QQ 好友 = 一个 DSH 会话 |
| 群聊 | 默认必须 @ 机器人；自动带上最近 N 条群聊作为上下文 |
| 会话持久化 | sessionId 由 QQ 号/群号确定性派生，DSH 重启后按同一会话恢复上下文 |
| 访问控制 | 私聊 / 群聊分别支持 `open` / `allowlist` / `disabled` |
| 命令 | `/help` `/new` `/status` `/stop` `/compact` |
| 长回复 | 按 `textChunkLimit` 自动分段，尽量不切断代码块 |
| 可靠性 | 消息去重、单会话串行队列、forward 模式自动重连、闲置会话回收 |
| 传输 | forward（插件连 SnowLuma 的 wsServers）或 reverse（SnowLuma 连插件） |

## 前置条件

1. Windows（SnowLuma 需要往真实 QQ 进程注入，本机最省事；也可 Docker，见 SnowLuma 文档）。
2. 已安装并能正常登录的 **QQ 客户端**（SnowLuma 只支持扫码登录）。
3. **DSH 桌面端**（本插件安装在 DSH profile 里）。
4. Node.js 20.3+（仅构建插件时需要；运行在 DSH 进程内）。

## 一、先让 SnowLuma 跑起来

> SnowLuma 是第三方项目，与腾讯无关；个人 QQ 走第三方协议存在账号风险，请自行评估并遵守《QQ 用户协议》。

1. 从 [SnowLuma Releases](https://github.com/SnowLuma/SnowLuma/releases) 下载 Windows 完整发行包，解压。
2. 双击 `launcher.bat`，按提示打开 `http://localhost:5099` 的 WebUI（首次启动日志里有临时密码），在 WebUI 里让 QQ 扫码登录。
3. 确认 WebUI 显示账号在线、OneBot 适配器已启用。

### SnowLuma 的 OneBot 配置

配置文件在 SnowLuma 目录下的 `config/onebot.json`（全局）和 `config/onebot_<QQ号>.json`（单账号覆盖），改完重启 SnowLuma。

**方式 A：插件主动连 SnowLuma（本插件默认 `mode: forward`）**

保持默认的 `wsServers` 即可，只需要把 `accessToken` 抄下来给插件用：

```json
{
  "networks": {
    "wsServers": [
      {
        "name": "ws-default",
        "enabled": true,
        "host": "127.0.0.1",
        "port": 3001,
        "path": "/",
        "role": "Universal",
        "accessToken": "把这里替换成你自己的随机串",
        "messageFormat": "array",
        "reportSelfMessage": false
      }
    ]
  }
}
```

插件配置：`url: ws://127.0.0.1:3001`，`accessToken` 填同一个值。

**方式 B：SnowLuma 连插件（本插件 `mode: reverse`）**

SnowLuma 侧加一个 `wsClients`：

```json
{
  "networks": {
    "wsClients": [
      {
        "url": "ws://127.0.0.1:6700/onebot/v11/ws",
        "role": "Universal",
        "accessToken": "同一个随机串",
        "reconnectIntervalMs": 5000
      }
    ]
  }
}
```

插件配置：`mode: reverse`、`host: 127.0.0.1`、`port: 6700`、`path: /onebot/v11/ws`，`accessToken` 同上。

> `role` 必须是 `Universal`（同时收发），`Api` / `Event` 单独模式本插件不支持。
> `messageFormat` 推荐 `array`；填 `string`（CQ 码）也能解析。

## 二、构建并安装插件

在插件源码目录：

```powershell
cd C:\path\to\dsh-snowluma
pnpm install
pnpm build          # 产物在 dist/
pnpm test           # 用例：解析/分段/会话键/队列/传输/端到端
```

### 安装（推荐：一键脚本）

```powershell
pwsh -File .\scripts\install.ps1
```

脚本会：检查 `dist/` → 用 DSH 自带的 pnpm 把本包以 `file:` 依赖装进 `%USERPROFILE%\.dsh\profiles\desktop` → 把 `dsh-snowluma` 写进 `dsh.profile.bundles`。改之前会自动备份 `package.json` / `cordis.patch.yml`，出错自动回滚。

DSH 会监听 profile 的 `package.json` / `cordis.patch.yml`，**保存后约 2 秒插件就会热加载**，通常不用重启；如果没生效再重启桌面端。

### 安装（手动）

```powershell
cd $env:USERPROFILE\.dsh\profiles\desktop
pnpm add "file:C:/path/to/dsh-snowluma"
```

然后把包名加进 `package.json` 的 `dsh.profile.bundles`：

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@tencent-connect/dsh-qqbot",
        "dshmarket",
        "@restregular/dsh-memory",
        "dsh-snowluma"
      ]
    }
  }
}
```

插件自带的 `cordis.patch.yml` 会被自动应用，把节点插进插件树。

> ⚠️ 必须走 bundle。profile 的 `cordis.patch.yml` **只能覆盖已存在的节点**（`- id: xxx` 匹配不到时会打 `patch: entry not found` 警告并跳过），所以直接往里写一个 `- id: dsh-snowluma` 是**不会加载**的。要在 patch 里自己插入，得用 `insert` 形式：
>
> ```yaml
> - insert:
>     - id: dsh-snowluma
>       name: dsh-snowluma
>       config:
>         mode: forward
>         url: ws://127.0.0.1:3001
>         accessToken: '你的 OneBot access token'
> ```
>
> 二选一即可，别同时用，否则会重复挂载。

装好之后，profile 的 `cordis.patch.yml` 里用同一个 id 覆盖默认配置（DSH 会把这里的字段合并到 bundle 插入的节点上）：

```yaml
- id: dsh-snowluma
  name: dsh-snowluma
  config:
    mode: forward
    url: ws://127.0.0.1:3001
    accessToken: '你的 OneBot access token'
    cwd: C:/path/to/your-workspace
```

### 验证

DSH 日志里应出现：

```
[dsh-snowluma] 插件已启动（mode=forward url=ws://127.0.0.1:3001，requireMention=true）
[dsh-snowluma] OneBot forward 已连接
[dsh-snowluma] 已登录 QQ: 123456789 (昵称)
```

然后在 QQ 私聊里发一句话，DSH 会话列表会出现一个新会话；回复会发回 QQ。

## 三、配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `forward` | `forward`=插件连 SnowLuma；`reverse`=SnowLuma 连插件 |
| `url` | `ws://127.0.0.1:3001` | forward 模式的 SnowLuma wsServers 地址 |
| `host` / `port` / `path` | `127.0.0.1` / `6700` / `/onebot/v11/ws` | reverse 模式监听参数 |
| `accessToken` | 空 | OneBot 鉴权；留空时读环境变量 `SNOWLUMA_ACCESS_TOKEN` 或 `ONEBOT_ACCESS_TOKEN` |
| `reconnectIntervalMs` | `3000` | forward 重连间隔 |
| `actionTimeoutMs` | `15000` | OneBot action 超时 |
| `provider` / `model` | 空 | 留空时向宿主 `agentDefaultModel` 服务取默认路由（桌面端=设置里的默认模型）。必须能解析出值，否则 system prompt 的 `{{model}}` 变量会让整轮报错 |
| `preset` | 空 | Agent preset id，留空用宿主默认 preset |
| `cwd` | 空 | Agent 工作目录。留空用宿主的 `workingDirectory.defaultDirectory`（桌面端通常落到 profile 目录），**建议显式指到你的工作区** |
| `requireMention` | `true` | 群聊是否必须 @ |
| `proactiveEnabled` | `false` | 群聊主动接话：不 @ 也可能回 |
| `proactiveChance` | `0.35` | 每条未 @ 群消息被接话的概率 |
| `proactiveCooldownMs` | `60000` | 两次主动接话的最小间隔 |
| `proactiveMinChars` | `2` | 少于该字数的群消息不主动接（有图片不受限） |
| `proactiveKeywords` | `[]` | 命中关键词必定接话（填机器人昵称最实用） |
| `crossChatEnabled` | `false` | 私聊/群聊互相关联：回复时带出另一侧最近聊天记录 |
| `crossChatLimit` | `8` | 每次注入另一侧记录的条数 |
| `crossChatWindowMs` | `1800000` | 跨会话记录有效期 |
| `crossChatCapacity` | `200` | 跨会话时间线容量 |
| `visionEnabled` | `true` | 图片理解：把 QQ 图片作为图片附件交给模型 |
| `visionMaxImages` | `2` | 单条消息最多附带几张图 |
| `visionMaxBytes` | `8388608` | 单张图片大小上限 |
| `avatarEnabled` | `true` | 聊到头像/长相时附上对方 QQ 头像图 |
| `avatarSize` | `640` | 头像尺寸（40/100/140/240/640） |
| `stickersEnabled` | `true` | 允许发表情包 |
| `stickersDir` | 空 | 自定义表情包目录（文件名即名字） |
| `stickersMaxPerMessage` | `1` | 单条回复最多发几张 |
| `grabEnabled` | `true` | 抓取别人发的图当表情包 |
| `grabDir` | 空 | 抓图目录（默认 `~/.dsh-snowluma/stickers-grab`） |
| `grabTtlMs` | `1800000` | `[sticker:last]` 的有效期 |
| `voiceEnabled` | `true` | 允许发语音（回复里写 `[voice:文本]`） |
| `voiceProvider` | `baidu` | `baidu`（免 key）/ `edge`（微软在线）/ `sapi`（Windows 自带）/ `http`（OpenAI 兼容） |
| `voiceName` | `zh-CN-XiaoyiNeural` | `edge` 音色名 / `sapi` 音色全名 |
| `voiceMaxChars` | `100` | 单条语音最大字数 |
| `voiceApiBase` / `voiceApiKey` / `voiceApiModel` / `voiceApiVoice` | 空 | `http` 后端的 OpenAI 兼容参数 |
| `qzoneEnabled` | `true` | 允许发 QQ 空间动态（`[qzone:内容]`） |
| `qzoneCooldownMs` | `1800000` | 两条动态最小间隔 |
| `outreachEnabled` | `false` | 自发消息：随机间隔自己找好友/群说话 |
| `outreachMinIntervalMs` / `outreachMaxIntervalMs` | `1800000` / `7200000` | 随机间隔上下限（30 分钟 ~ 2 小时） |
| `outreachDailyCap` | `6` | 每天最多主动发几条 |
| `outreachQuietStart` / `outreachQuietEnd` | `1` / `8` | 静默时段（支持跨零点） |
| `outreachTargetCooldownMs` | `21600000` | 同一对象冷却（6 小时） |
| `outreachFriends` / `outreachGroups` | `[]` | 允许主动私聊的 QQ / 群号 |
| `qzoneReplyEnabled` | `true` | 空间评论区互动：自动回说说下的新评论 |
| `qzoneReplyIntervalMs` | `600000` | 轮询空间评论间隔 |
| `qzoneReplyMaxPerCycle` | `2` | 每轮最多回几条 |
| `textChunkLimit` | `1500` | 单条 QQ 消息最大字符数，超出分段 |
| `processingTimeoutMs` | `1800000` | 单轮处理超时，超时打断本轮（0=不限制） |
| `sessionIdleTimeout` | `1800000` | 会话闲置多久回收（0=不回收） |
| `maxQueue` | `10` | 单会话排队上限，超出丢弃并提示 |
| `historyLimit` | `10` | 群聊上下文缓冲条数 |
| `groupPrompt` / `directPrompt` | 空 | 按场景追加的 system prompt（如“群聊里简短口语化回复”） |
| `commandPrefix` | `/` | 命令前缀 |
| `commandsEnabled` | `true` | 是否允许 QQ 侧使用命令 |
| `access.c2cMode` / `access.c2cAllow` | `open` / `[]` | 私聊访问控制（按 QQ 号） |
| `access.groupMode` / `access.groupAllow` | `open` / `[]` | 群聊访问控制（按群号） |
| `debug` | `false` | 打印原始 OneBot 事件 |

## 四、命令

| 命令 | 作用 |
| --- | --- |
| `/help` | 帮助 |
| `/new`（`/reset`） | 开新会话，丢弃上下文（旧的持久化会话不会删，只是不再使用） |
| `/status` | 会话 id、模型、消息数、最后活动时间 |
| `/stop` | 打断正在进行的回答 |
| `/compact` | 原地压缩历史（宿主提供 compaction 服务时可用） |
| `/qz`（`/空间`、`/动态`） | 列出最近 5 条 QQ 空间说说（含 tid），用于精准点赞/评论 |

命令不会进入模型上下文。

### QQ 空间：发动态 / 读动态 / 点赞 / 评论

回复里用这些标记，插件会调用 SnowLuma 的空间动作（`send_qzone_msg` / `get_qzone_msg_list` / `like_qzone` / `comment_qzone`）：

| 标记 | 作用 |
| --- | --- |
| `[qzone:内容]` | 发一条说说 |
| `[qzone_like:last]` / `[qzone_like:tid]` | 给最新一条 / 指定动态点赞 |
| `[qzone_comment:last\|内容]` / `[qzone_comment:tid\|内容]` | 评论最新一条 / 指定动态 |

- 用户在 QQ 里发 `/qz`（或 `/空间`、`/动态`）会列出最近 5 条说说（带 tid 前 8 位、评论数），拿到 tid 就能精确点赞/评论
- 发说说默认 15 分钟冷却（`qzoneCooldownMs`），点赞/评论不设冷却
- 只支持纯文本；图片/视频动态需要另接空间接口
- 空间动作失败只记日志并继续聊天，不会打断回复

### 空间评论区互动

`qzoneReplyEnabled: true`（默认）时，插件按 `qzoneReplyIntervalMs` 轮询自己最近 5 条说说，
发现「别人发的、还没回过」的评论就交给模型写一句回复（20 字内），再以**楼中楼**回在对方那条评论下面
（调用 `comment_qzone` 的 `comment_id` + `comment_uin`，指向一级父评论）：

```yaml
qzoneReplyEnabled: true
qzoneReplyIntervalMs: 600000   # 10 分钟扫一次
qzoneReplyMaxPerCycle: 2       # 每轮最多回 2 条，防刷
```

> ⚠️ 楼中楼需要 **SnowLuma ≥ 2.2.0**。2.1.1 的运行时没有 `replyQzoneComment` 实现，
> 传了 `comment_id` 也会退化成顶层评论。升级 SnowLuma 后无需改插件配置。

- 已回过的评论记在 `~/.dsh-snowluma/qzone-reply-state.json`，重启也不会重复回
- 夜间静默沿用 `outreachQuietStart/End`；模型可以选择「沉默」跳过

### 自发消息（自己找人聊天）

`outreachEnabled: true` 后，插件每隔一段**随机**时间醒一次，把「可聊对象」交给模型，由模型自己决定：

- 说要跟谁聊（`friend:QQ号` 或 `group:群号`）、说什么（一句话，20 字内）；
- 或者回一个「沉默」——这次就不发。

```yaml
outreachEnabled: true
outreachFriends: ['100000001', '100000004']  # 允许私聊的 QQ
outreachGroups: ['100000003']                   # 允许说话的群
outreachMinIntervalMs: 1800000                  # 随机间隔 30 分钟 ~ 2 小时
outreachMaxIntervalMs: 7200000
outreachDailyCap: 6                             # 每天最多 6 条
outreachQuietStart: 1                           # 凌晨 1 点到 8 点不发
outreachQuietEnd: 8
outreachTargetCooldownMs: 21600000              # 同一个人 6 小时内只主动找一次
```

节奏是随机的（不是定时任务），内容由模型按当时的时间和上下文自己写；静默时段、每日上限、对象冷却三道闸都在插件里兜底。

### 群聊主动接话

默认只回 @，开了主动接话后会像群友一样偶尔插一句：

```yaml
proactiveEnabled: true
proactiveChance: 0.35        # 每条没 @ 的消息有 35% 概率接
proactiveCooldownMs: 60000   # 说完一句后 60 秒内不再主动开口
proactiveMinChars: 2         # “嗯”“哈”这种不接
proactiveKeywords: ['大肥鱼'] # 有人叫名字必定接
```

- 被 @ 永远回，不受概率和冷却限制。
- 主动接话时也会带上群聊上下文缓冲，接得上话。
- 想“每条都回”就把 `proactiveChance` 设成 1、冷却设小；想安静就设 `proactiveEnabled: false`。

### 私聊 / 群聊互相关联

开启 `crossChatEnabled` 后，插件会在内存里维护一条跨场景的近期消息时间线：

- **在群里回某人**：会把这个人最近在私聊里说过的话一起给模型，prompt 里明确标注「这是私聊内容，群里不要复述」；
- **私聊回复**：会带上群里最近聊的内容（优先这个人自己发的），让回答接得上群里的梗。

```yaml
crossChatEnabled: true
crossChatLimit: 8            # 每次最多带 8 条
crossChatWindowMs: 1800000   # 只带 30 分钟内的
```

> 隐私提醒：群里回复时只注入「当前说话者本人」的私聊内容，但模型仍可能间接透露。
> 对陌生人多的群，建议配合 `access.groupMode: allowlist` 使用，或直接关掉这个开关。

### 图片理解

`visionEnabled: true`（默认）时，QQ 里的图片会被下载并作为**图片附件**塞进同一轮消息，
模型能直接“看见”图，不用再自己调工具：

- 图片来源支持：`http(s)` URL、本地路径、`base64://`，都不行时用 OneBot `get_image` 兜底；
- 按 magic bytes 判断格式，只放行 png/jpeg/gif/webp；
- 超过 `visionMaxBytes` 或格式不认识会跳过，并**退回文字链接**（有 web 工具的模型仍能自己取）；
- 单条消息最多带 `visionMaxImages` 张，避免上下文爆掉。

### 头像识别

消息里聊到「头像 / 长相 / 照片 / 自拍 / 爆照 / 颜值」时，插件会去 QQ 头像 CDN 取**说话者**（以及被 @ 的人，
最多 `visionMaxImages` 个）的头像，作为图片附件塞进同一轮消息，并在正文里标注附了谁的头像：

```yaml
avatarEnabled: true
avatarSize: 640   # 40/100/140/240/640
```

- 头像地址：`https://q1.qlogo.cn/g?b=qq&nk=<uin>&s=<size>`，取不到时退回 `q2.qlogo.cn/headimg_dl`
- 所以群友让她「点评我头像」时，她是真的看得到，而不是靠猜
- 关掉 `avatarEnabled` 就退回「只读文字描述」的模式

需要宿主的 `attachments` 服务（桌面端默认有）；拿不到附件时同样退回链接模式，不会报错。

### 表情包

模型回复里写 `[sticker:笑死]`，出站时就会把标记换成真正的图片消息发出去（文本会先发，表情包跟随其后）：

- 自带 8 张：`笑死`、`6`、`无语`、`???`、`好家伙`、`在吗`、`牛啊`、`睡了`（在 `assets/stickers/`）
- 自定义：把图片丢进 `stickersDir`，**文件名就是名字**；也可以放一份 `index.json`（`{"名字": "文件.png"}`）做中文名映射
- 只认 png/jpg/gif/webp，发送时转成 `base64://` 图片段，不依赖 QQ 侧能访问本机路径
- 单条最多 `stickersMaxPerMessage` 张（默认 1），避免刷屏
- 可用名字会随 system prompt 一起给模型（最多列 12 个），所以不用额外配工具

需要替换成自己的表情包库时，把 `stickersDir` 指向一个文件夹即可；自带的那套会一并保留。

### 抓图当表情包

别人在群里发的图会被自动存下来（`grabEnabled`，默认开）：

- 落盘到 `~/.dsh-snowluma/stickers-grab`，文件名就是表情包名字（`grab_20261022_210612_ab12`）
- 存完立刻可用，回复里写 `[sticker:grab_...]` 就能发回去；重启用库里照样有
- **`[sticker:last]`**：直接发本会话最近一张收到图（默认 30 分钟内有效），最适合「他发了个表情包，我接一句再甩回去」
- 每个会话只记最近 3 张，目录最多留 100 个文件（超出删最旧的）
- 模型写的标记如果解析不到，会被**丢弃**，不会把 `[sticker:xxx]` 原文漏进聊天

抓到的图不会自动重命名成有含义的名字——想让库更好用，把想要的图拷进 `stickersDir` 并按内容命名即可。

### 语音

回复里写 `[voice:要说的话]`，插件合成语音后以 OneBot `record` 段（base64）发出，SnowLuma 会转成 QQ 语音：

- `voiceProvider: baidu`（默认）：百度翻译 TTS，免 key、国内可直连，女声，比 Windows 自带自然
- `voiceProvider: edge`：微软在线神经语音（`voiceName` 填 `zh-CN-XiaoyiNeural` 等），需要能连 `speech.platform.bing.com`
- `voiceProvider: sapi`：Windows 自带语音，离线但生硬（默认慧慧）
- `voiceProvider: http`：任意 OpenAI 兼容 `/audio/speech`（Fish Audio、SiliconFlow、自建 GPT-SoVITS 网关）

> 想要特定角色的二创音色（比如「鲸鱼娘西丝特」在 Fish Audio 上的模型），
> 要么给 `http` 后端配一个能访问的 Fish Audio API Key + 模型 id，要么本地跑 GPT-SoVITS。
> 机器直连 fish.audio 不通时，需要代理或本地模型。

## 五、行为细节

- **会话映射**：`snowluma:<机器人QQ>:<private|group>:<好友QQ或群号>` → SHA-256 派生 UUID 作为 DSH sessionId。
- **恢复**：每次首次消息先 `agents.resume()`，失败才 `agents.create()`；DSH 重启、插件重载后上下文仍在。
- **群上下文**：未被 @ 的消息只进内存缓冲（`historyLimit` 条），被 @ 时随消息一起投给模型，投递后清空。
- **串行化**：同一会话的消息排队执行（`maxQueue`），避免多轮互相打断。
- **去重**：按 `message_id` 做 5 分钟 TTL 去重，防止重连/双通道重复回答。
- **出站**：只发最终 assistant 文本，不转发流式增量与工具调用；`turn/end` 报错时回一条 `⚠️ 这轮出错了：<code>`。
- **闲置回收**：`sessionIdleTimeout` 到点且 agent 空闲时释放内存会话，下次消息按同一 sessionId 恢复。
- **群名感知**：群消息会在 prompt 里带上 `[你正在群「群名」里]`（Redis 式缓存 `get_group_info`，拿不到就回退群号）。

## 六、安全与风险

1. **个人 QQ 走第三方协议有封号风险**，SnowLuma 也是注入式 hook。不要用主号、不要用于商业群发。
2. **不要公网暴露** OneBot / WebUI 端口；`host` 保持 `127.0.0.1`，并设置随机 `accessToken`。
3. 群聊建议 `groupMode: allowlist`，只放行自己的群；陌生私聊建议 `c2cMode: allowlist`。
4. 插件继承 DSH 的权限策略：QQ 侧发来的话会驱动 DSH Agent。若不想让 QQ 里的人触到本机文件，把 `preset` 指到一个工具受限的 preset，或给 DSH 用只读沙箱。

## 七、排障

| 现象 | 排查 |
| --- | --- |
| 日志有「插件已启动」但没有「OneBot 已连接」 | SnowLuma 是否在跑？`wsServers` 是否启用、端口/路径是否一致？reverse 模式下 SnowLuma 的 `wsClients.url` 是否指向插件？ |
| 连接被踢（1008） | `accessToken` 不一致（插件侧 / SnowLuma 侧）。 |
| 连上了但发消息没反应 | 群聊是否 @ 了机器人（`requireMention`）；`access` 是否放行；把 `debug: true` 打开看是否收到事件；SnowLuma WebUI 里 OneBot 适配器是否只开了 `Event` 或 `Api`。 |
| 回复发不出去 | 看 DSH 日志里的 `OneBot action 失败: …`。常见是 QQ 被风控、群号/好友号不对、消息过长（调小 `textChunkLimit`）。 |
| 上下文串了 / 想重开 | 发 `/new`；或看 `/status` 的 sessionId 是否符合预期。 |
| DSH 里看不到 QQ 会话 | `sessionIdleTimeout` 到点会被回收，属于正常；也可以在 DSH 会话列表按 `snowluma:` 前缀找。 |
| SnowLuma 扫码后频繁掉线 | QQ 客户端更新后 hook 失效，换 SnowLuma 新版本；同时确认没有其他注入工具抢占。 |

## 八、卸载

```powershell
cd $env:USERPROFILE\.dsh\profiles\desktop
pnpm remove dsh-snowluma
```

并从 `package.json` 的 `dsh.profile.bundles` 里删掉 `dsh-snowluma`（若手动加过节点，也从 `cordis.patch.yml` 删掉），重启 DSH。

## 九、开发

```
src/
  index.ts            插件入口：传输 + 会话桥 + 出站 + 生命周期
  config.ts           schemastery 配置（DSH 设置面板/配置校验共用）
  logger.ts
  onebot/
    types.ts          OneBot v11 事件/响应类型
    segments.ts       消息段解析（array / CQ 码）、文本分段
    transport.ts      forward WS 客户端 / reverse WS 服务端、鉴权、echo、重连
  bridge/
    keys.ts           sessionKey → sessionId 派生
    sessions.ts       QQ 会话 ↔ DSH Agent（resume/create/回收/压缩）
    inbound.ts        访问控制、群上下文、命令、投递
    outbound.ts       assistant 文本 → QQ
    commands.ts       命令解析与文案
    gate.ts / history.ts / queue.ts / dedupe.ts
test/                 node:test 用例（含真实 WebSocket 的端到端冒烟）
```

```powershell
pnpm build        # tsc → dist/
pnpm typecheck
pnpm test         # 需要先 build（测试直接跑 dist/）
pwsh -File .\scripts\sync-dist.ps1   # 改了源码后必须同步到 profile
```

> ⚠️ profile 用 `file:` 依赖安装时，pnpm 会把文件**硬链接/复制**进 `node_modules/dsh-snowluma`：
> 改过的文件会自动跟着变，但**新增文件不会自动出现**（比如新加的 `bridge/proactive.js`），
> 插件加载会报 `Cannot find module`。改完源码跑一次 `scripts/sync-dist.ps1`，再改一下
> profile 的 `cordis.patch.yml`（任一配置值）触发重载即可。

### 不装 SnowLuma 也能联调

`scripts/fake-onebot-server.mjs` 是一个假的 SnowLuma / OneBot 服务端：监听 3001，回应 `get_login_info`，插件连上 3 秒后模拟一条 QQ 私聊，并打印插件回发的 `send_private_msg`：

```powershell
node scripts/fake-onebot-server.mjs 3001        # FAKE_USER_ID=44 可换发送者
```

配合 DSH 的热加载（改 profile 里的 `cordis.patch.yml` 就会重载插件），可以在不装 QQ 的情况下验证「QQ 消息 → DSH Agent → DeepSeek → 回发」整条链路。

已知边界（v0.1）：

- 不做流式输出（QQ 侧一次性发最终文本）。
- 不下载 QQ 图片到本地，只把图片 URL 附在消息里（模型有 web 工具时才能看）。
- 不处理戳一戳、红包、语音 ASR、文件上传等通知类事件。
- 仅支持单个 OneBot 连接（多账号请用各自账号级的 SnowLuma 配置 + 多份 profile）。

---

参考：SnowLuma 文档 <https://snowluma.github.io/zh/docs/>、OneBot v11 标准 <https://github.com/botuniverse/onebot-11>。
