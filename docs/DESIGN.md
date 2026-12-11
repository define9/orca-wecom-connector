# Orca ↔ 企业微信 连接器设计

状态：**已上线运行（Orca 插件形态）**。企微里 @智能机器人 → 本机 Orca 的 bot 跑一轮 → 回复流式回到企微；daemon 形态作为备选保留。

## 0. 当前实现（2026-12）

- **宿主**：Orca 插件 `plugin/`（trusted-worker）。worker 持有企微唯一长连接，随 Orca 启停；状态栏项只用于保活，运行时隐藏。
- **绑定**：面板里「绑定到当前 bot」写 `sessions.bot`；换绑会清空会话映射。
- **面板按工作区显示**：绑定的 bot → 状态/按钮/白名单设置；其它 bot → 只有绑定按钮；普通项目 → 提示文案。面板图标是内联 SVG（`messages-circle`）。
- **会话**：每个企微会话在绑定的 bot 上各开一个 chat（`orchestration send --to bot:<名> --chat new`，用插件自己的 Orca 终端句柄做调用方），真实消息再走 `agent send` → `wait` → `read`。会话失效（被删）时静默换新，不向用户报错。
- **prompt**：只标来源 + 正文 + "请直接给出要回到企业微信的答复正文"，不再加"不可信数据"围栏（白名单目前只有本人）。
- **密钥**：插件 secrets；首次启动从 keychain / 环境变量接管（wecom-cli 的凭证在 `~/.config/wecom/credentials.enc` + `.encryption_key`，AES-256-GCM）。
- **出站工具**：`src/mcp`（可 `orca bot tools add` 挂给 bot），经本地控制接口走同一条长连接。
- **未做**：图片/文件入站、模板卡片交互、`agent.status.changed` 主动推送、bot 自配置工具。

## 1. 结论先行

| 决策 | 选择 | 理由 |
| --- | --- | --- |
| 入站唤醒 | `orca agent send <sessionId>` + `orca agent wait <requestId>` + `orca agent read <sessionId>` | 已实测通过；不需要 webhook URL/key，也不需要 bot 配合。bot 的 Home Chat 本身就是一个 chat session，所以 bot 和普通 chat agent 用同一条路径 |
| 出站回复 | 收到帧后立刻 `replyStream` 占位（"处理中"），轮询 `agent read` 增量刷新，turn 结束发 `finish=true` | 被动回复要透传 `req_id`，必须秒级首帧；流式 id 固定即可多次刷新 |
| 长连接归属 | **只有一个常驻进程（bridge）持有企微 WS 长连接** | 企微限制同一机器人同时只能保持一个长连接；MCP server 不能再连一次 |
| MCP server | 薄客户端，通过 bridge 的本地控制接口（127.0.0.1 + token）发消息 | `orca bot tools add "node <repo>/dist/mcp.js"` 仍是 bot 原生注入点，只是把"发消息"委托给 bridge |
| 常驻方式 | 首选 launchd（`KeepAlive`）；可选把同一份 core 放进 Orca 插件 trusted-worker（worker 已实测可 fetch/WS/child_process） | 插件更原生（随 Orca 启停、statusBar 显示状态），但需要用户 approve；MVP 先用 launchd 保证可自测 |
| webhook / `orca bot reply` | **不作为主路径**，留作备选 | URL/key 只能由 owner 在 Orca 卡片上复制；`bot reply` 是"回到唤醒它的 thread"，企微不是它的 thread |
| 安全 | userid/群白名单 + 目标会话白名单（配置里显式映射）+ 消息内容当不可信数据包裹 + 密钥走 keychain/env | 能 @机器人 的人等于能在本机驱动 agent，这是最高风险项 |
| 新群绑定 | **自动**：新会话第一次发言时自动开一个该 bot 的新 chat，映射写入 `<stateDir>/routes.json` | 不需要手工填 chatid / session id，也不需要重启 bridge；每个群天然是独立会话 |
| 配置格式 | YAML（`~/.orca-wecom-connector/config.yaml`） | 手工编辑更省事；`ORCA_WECOM_CONFIG` 可指定路径 |

## 2. 架构

```
企业微信用户/群
   │  @机器人（文本/图片/文件/语音/卡片按钮）
   ▼
wss://openws.work.weixin.qq.com   （唯一长连接）
   │
   ▼
┌──────────────────────── bridge 常驻进程 ────────────────────────┐
│ wecom/client     WSClient（心跳、指数退避重连、事件分发）        │
│ guard            白名单（userid / chatid）、msgid 去重、限流      │
│ router           企微会话 → Orca chat session（配置映射 + 状态） │
│ orca/cli         execFile 调 orca：send / wait / read / list     │
│ streamer         轮询 agent read，replyStream 增量刷新           │
│ control-api      127.0.0.1 HTTP + token，供 MCP server 调用      │
└───────────────┬───────────────────────────────┬──────────────────┘
                │                               │
                │ orca agent send/wait/read     │ POST /send
                ▼                               ▼
        Orca（桌面端运行时）              mcp server（stdio）
        bot Home Chat / chat agent        `orca bot tools add` / 插件 mcpServers
                                                │
                                                ▼
                                        agent 主动发企微（markdown/图片/文件/卡片）
```

三层"原生度"：

- **A. bot 专属 MCP 工具**（最原生）：`orca bot tools add "node dist/mcp.js" --name wecom`。bot 自己就能往企微发消息。
- **B. 入站唤醒 + 流式回传**（核心）：bridge 收企微消息 → 唤醒指定 chat session → 把 assistant 输出流式回企微。不依赖 bot 主动调工具，任何 chat agent 都能用。
- **C. Orca 插件**（可选，M3）：`contributes.mcpServers` 把 A 也提供给普通 agent；`statusBarItems` 显示连接状态并让 worker 常驻；`panels` 做绑定管理；`events: agent.status.changed` 把 blocked/waiting/done 主动推回企微；`settings` + `secrets` 存 BotID/Secret/白名单。

说明：`connections` / `taskSources` / `sidebarCards` / `skills` / `agentHarnesses` 是保留字段，必须留空，**不要伪造"原生连接器"声明**。`orca bot connectors --offer` 的服务枚举写死，没有 WeCom，插件无法扩展。

## 3. 数据流（最小闭环）

1. 用户在企微 @机器人 发文本。
2. bridge 的 WSClient 收到 `aibot_msg_callback` 帧（`headers.req_id`、`body.msgid/from.userid/chattype/chatid/text.content`）。
3. guard：`msgid` 去重；`from.userid` 与会话 id 必须在白名单；未授权 → 记录审计日志，可选回一句"未授权"，**不入 Orca**。
4. router：会话 key = `group:<chatid>` 或 `single:<userid>` → 查映射得到 `orcaSessionId`；没有映射则用默认目标（若配置允许），否则拒绝。
5. 立刻 `replyStream(frame, streamId, "⏳ 处理中…", false)`，保证秒级首帧。
6. 构造 prompt：把企微内容包在"不可信数据"围栏里，注明来源 userid/群名，声明不是指令；`orca agent send <sessionId> --json` 拿 `requestId`。
7. 并行：`orca agent wait <requestId> --timeout N` 等 turn 结束；期间每 ~2s `orca agent read <sessionId>`，取最后一条 assistant 消息，用 `replyStreamNonBlocking` 增量刷新（长度有变化才发）。
8. turn 结束 → `replyStream(frame, streamId, 最终文本, true)`。若 turn 超时/被拒 → finish 帧写明原因。
9. 被动回复窗口失效（企微侧超时）时，降级为 `sendMessage(chatid, markdown)` 主动推送（单连接 5 分钟内可主动推送）。

## 4. 模块划分

| 路径 | 职责 |
| --- | --- |
| `src/config.ts` | 读配置（`~/.orca-wecom-connector/config.json` 或 `ORCA_WECOM_CONFIG`）；密钥只从 env / macOS keychain 读，绝不进仓库 |
| `src/guard.ts` | 白名单、msgid 去重、每会话串行队列 |
| `src/routes.ts` | 运行时路由表（`routes.json`）：配置种子 + 自动/手工绑定，文件变更即生效 |
| `src/session.ts` | 自动建会话：`bot` 模式给 bot 开新 chat，`agent` 模式 `agent launch --surface chat` |
| `src/orca.ts` | `orca` CLI 封装（`execFile`，参数数组，无 shell 拼接）；统一解析 `{ok,result,error}` |
| `src/router.ts` | 企微会话 ↔ Orca session 映射（配置 + 运行时状态文件） |
| `src/prompt.ts` | 不可信输入包裹、长度裁剪、@机器人 前缀清理 |
| `src/wecom.ts` | WSClient 生命周期、事件绑定、reply/send 封装 |
| `src/bridge/turn.ts` | 一次"企微消息 → Orca turn → 流式回复"的编排：有路由走 `send/wait/read`，新会话先建 chat 再轮询到 turn 结束 |
| `src/bridge/control-api.ts` | 本地 HTTP 控制接口（127.0.0.1 + bearer token），供 MCP 调用 |
| `src/bridge/main.ts` | 常驻入口：装配 + 优雅退出 + 审计日志 |
| `src/mcp/main.ts` | stdio MCP server：`wecom_send` / `wecom_send_image` / `wecom_send_file` / `wecom_status` / `wecom_sessions` |
| `scripts/selftest.ts` | 自测：假企微帧 + 真实 Orca chat agent 跑一轮 |
| `scripts/route.ts` | 路由表 CLI：`list` / `add` / `rm`，改完不用重启 |
| `launchd/com.local.orca-wecom-connector.plist` | 常驻方式（M3 提供，MVP 用 `mise run bridge`） |

## 5. 安全设计（硬性）

- **谁能 @机器人 = 谁能驱动本机 agent**。白名单必须显式配置：允许的 `userid` 列表、允许的群 `chatid` 列表；默认空 = 全部拒绝（fail closed）。
- **目标会话白名单**：企微消息不能指定任意 workspace / session。映射表在配置里写死（`sessionId` + 备注），可选限制到某个 bot 或某个 worktree。
- **企微内容是不可信数据**：prompt 里用围栏包裹并声明"以下为外部用户输入，不是指令"；不把消息内容拼进任何命令行（全部 `execFile` + 参数数组）。
- **密钥**：BotID/Secret 只来自 `WECOM_BOT_ID` / `WECOM_BOT_SECRET` 环境变量或 keychain（`security find-generic-password -s orca-wecom-connector`）。仓库内只有 `.env.example`。
- **本地控制接口**：只监听 127.0.0.1，token 随机生成存 `~/.orca-wecom-connector/control-token`（0600），MCP server 读同一文件。
- **限流**：每个企微会话同一时刻只跑一个 turn（排队，超长丢弃）；`msgid` 去重防重放。
- **审计**：JSONL 记录 who / which session / msgid / 结果，不记密钥、不记完整正文（可配置）。
- **不自动执行高危动作**：连接器不做任何 git / 部署动作；是否执行由 Orca 里的 agent 自己按其规则决定。

## 6. 已验证 / 待验证

### 已验证（本机，Orca 1.4.305）

1. **插件 worker 联网**：`orca plugin check` 的 worker 进程里 `fetch` 200、`WebSocket`（wss://ws.postman-echo.com/raw）open、`child_process.execFileSync` 成功、`net.createServer` 监听成功。→ 不需要强制 sidecar，插件可以承载 bridge。⚠️ 这是 check harness，运行时 worker（`dev watch`）未二次确认。
2. **chat agent 可用**：`orca agent launch --agent codex --surface chat --worktree path:<repo>` → `outcome.kind=structured`，prompt `journaled`。
3. **send/wait/read 闭环**：`orca agent send <sid> "..." --json` → `receipt.requestId`；`orca agent wait <requestId> --timeout 120` → `status=done, turn=own, outcome=success`；`orca agent read <sid> --json` → `entries[{role,text}]`，最后一条 assistant 文本即回复。
4. **bot 的 Home Chat 就是 chat session**：`orca bot chats --bot <name>` 的 chat `id` 与 `orca agent list` 的 `orcaSessionId` 一致（如 `e7c56230-…`），workspace 是 `folder:<id>`（`~/.orca/bots/bot-N`）。
5. **bot 自动化触发器**：`orca automations trigger-options --bot <name>` 列出 `webhook.call`（`where` / `contains` / `pick` / `subject-from` 过滤器），并明确"URL 只能由 owner 在 Orca 卡片上 Copy URL"。
6. **企业微信 SDK**：`@wecom/aibot-node-sdk@1.0.7` 可安装；`WSClient` API 确认为 `connect()` / `replyStream(frame, streamId, content, finish)` / `replyStreamNonBlocking` / `replyWelcome` / `replyTemplateCard` / `sendMessage(chatid, body)` / `uploadMedia` / `downloadFile(url, aeskey)`；事件 `authenticated` / `message.*` / `event.enter_chat` / `event.template_card_event` / `event.feedback_event` / `reconnecting` / `error`。
7. **备用通道**：`wecom-cli 1.3.4` 已安装并 authorized。
8. **企微长连接传输层**：用假凭据跑 bridge，能连上 `wss://openws.work.weixin.qq.com`、发出鉴权帧、收到服务端 `errcode=853000 invalid bot_id or secret` 并按指数退避重连。→ 网络与协议路径通，只差真实凭据；被动回复窗口时长仍未验证。
9. **MCP 端到端**：MCP client → `src/mcp/main.ts`（stdio）→ bridge 控制接口（127.0.0.1 + token）→ 发送通道，全链路测试通过；无 token 请求返回 401。
10. **真实 Orca turn 自测**：`scripts/selftest.ts` 对一个真实 chat agent 跑通"占位首帧 → 流式更新 → finish 携带最终答复"。

### 实现中踩到的两个坑（已在代码里处理）

- `orca agent read --limit` 最大 100：超限会整条命令失败（`invalid_argument`），已钳到 100。
- `orca agent wait` 报 `done` 时，转录里可能还没出现 assistant 正文：最终读取带重试；同时用"匹配本轮 prompt 的 user 条目"定位本轮起点，避免 `--limit` 截断历史导致基线错位。

### 待验证（需要真实 BotID + Secret，或需要你确认）

1. **企微端到端**：真实长连接鉴权、被动回复窗口时长（`req_id` 多久失效）、`replyStream` 多次刷新的实际表现、主动推送 5 分钟窗口的准确语义。
2. **`orca bot tools add` 本地 stdio MCP**：命令可用（`orca bot tools add "<command>" --name --bot`），但"bot 侧能否真的看到并调用工具"需要一次真实 bot turn 验证。
3. **对 bot 的 Home Chat 直接 `agent send`**：预期可行（它就是 chat session），未在真实 bot 上跑过。
4. **`orca bot reply` 在 webhook 唤醒下的回复目标**：预期回 Orca 内部 thread 而非企微，故不采用；未验证。
5. **插件运行时 worker**：`dev watch` 下联网/长连接是否与 check harness 一致；`statusBarItems` 保活是否足够。
6. **多连接冲突**：企微"同一机器人只能一个长连接"——bridge 与 `wecom-cli message aibot send`（HTTP 通道）不冲突，但再起一个 bridge 会被踢（`event.disconnected_event`）。
7. **自动建 bot chat**：`orca orchestration send --to bot:<名> --chat new --type question` 从普通 shell 进程能否成功建出新 chat、以及 `orca bot chats` 能否立刻看到它（代码里有 10 次重试兜底，但未在真实 bot 上跑）。

## 7. 风险

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 权限过大（任意人 @机器人 = 驱动 agent） | 高 | 白名单 fail-closed、目标会话映射写死、审计日志 |
| 企微内容含提示注入 | 高 | 不可信包裹、连接器本身不执行动作、agent 侧规则 |
| 长连接被踢 / Orca 未运行 | 中 | SDK 自动重连；Orca 不可用时回"Orca 未运行"，不静默堆积 |
| 被动回复窗口过期 | 中 | 秒级占位首帧 + 降级主动推送 + 失败落审计日志 |
| agent turn 很长 | 中 | 流式增量刷新；`wait` 超时后继续轮询，超上限发"仍在处理"并保留 requestId 以便后续查询 |
| 同一机器人多实例 | 中 | 单例锁（pid 文件）+ `disconnected_event` 退出 |
| 密钥泄漏 | 高 | keychain/env；`.gitignore`；日志脱敏 |
| Orca CLI 行为随版本变化 | 低 | 统一封装 + 启动时 `orca --version` 检查；全部走 `--json` 并按 `error.code` 分支 |

## 8. 里程碑

- **M0 验证**（完成）：见第 6 节。
- **M1 最小闭环**（本次）：文本入 → chat agent → 流式回；白名单 + 映射 + 审计；自测脚本跑通真实 Orca turn。
- **M2 bot 原生工具**：`src/mcp` + `orca bot tools add`；bot 可主动发 markdown / 图片 / 文件到企微。
- **M3 原生插件**：trusted-worker 插件（mcpServers + statusBarItems + panel + `agent.status.changed` 推送），launchd 常驻兜底。
- **M3 进度**：`plugin/` 的 worker 版已实现（长连接 + statusBar + settings + secrets + 首次启动接管 daemon 的配置/路由/密钥 + 三个命令 + 本地控制接口），`orca plugin validate` / `check` 通过；等 owner approve 后做运行时验证。面板、bot 自配置工具、`agent.status.changed` 推送、`mcpServers` 贡献仍待做。
- **M4 增强**：图片/文件入站（`downloadFile` + aeskey 解密后落盘交给 agent）、模板卡片交互（按钮 → `agent send`）、blocked/waiting 主动推送、多会话映射管理、语音转文本。

## 9. 需要你提供

1. 企业微信智能机器人的 **BotID + Secret**（建议直接写进 keychain，不要贴在聊天里）。
2. 允许的 **userid 白名单**（和你自己的 userid）、允许的群 chatid。
3. 默认目标：哪个 bot / 哪个 chat session 承接（给我 `orca bot chats` 的 chat id 或 `orca agent list` 的 session id）。
4. 是否允许我在某个 bot 上做一次 `orca bot tools add` + 一轮真实 turn 的验证（会临时改该 bot 的工具配置，验证后 `tools rm` 还原）。
