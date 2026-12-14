# orca-wecom-connector

企业微信智能机器人 ↔ 本机 Orca bot 的连接器：在企微里 @机器人，消息转给本机 Orca 的 bot 跑一轮，回复流式回到企微。

设计、已验证/待验证项见 [docs/DESIGN.md](docs/DESIGN.md)。

## 推荐：Orca 插件

`plugin/` 是连接器的 Orca 插件。worker 持有企微唯一一条长连接，随 Orca 启停；配置在插件设置里，BotID/Secret 存在插件加密 secrets 里。

```bash
npm install
npm run build:plugin                                    # 产出 plugin/dist/worker.mjs 与 mcp.mjs（已 bundle）
orca plugin validate plugin --json
orca plugin inspect plugin --json                       # 看它要的权限
orca plugin dev load plugin --approve <fingerprint>     # 启用（跑代码的插件需要你本人 approve）
```

`plugin/dist` 随仓库提交（从 Git 安装时 Orca 不会替你跑构建）；改了 `src/` 或 `plugin/src/` 之后重新 `npm run build:plugin`。

启用后右侧栏会出现「企业微信」面板（Orca 原生 components 面板，`plugin/src/panel.tsx`，由 Orca 直接转译、无需构建），按当前工作区显示不同内容：

| 当前工作区 | 面板内容 |
| --- | --- |
| 绑定的 bot | 三个子 tab：**连接**（状态、暂停/恢复、重连、挂企微工具、企微机器人扫码绑定）、**会话**（已拉起的会话）、**设置**（白名单四项） |
| 其它 bot | 一颗「绑定到当前 bot」按钮 + 企微机器人卡片 |
| 普通项目 | 一段提示：去绑定的 bot 工作区查看 + 企微机器人卡片 |

子 tab 的选择由 Orca 持久化（`atom(..., { persist: 'plugin' })`），面板重载后保持。

命令面板里还有 `WeCom: Show connection status` / `WeCom: Reconnect` / `WeCom: Pause / Resume` / `WeCom: Attach the WeCom tool to the configured bot`。

- **绑定 bot**：在目标 bot 的工作区点「绑定到当前 bot」。换绑会清空已有会话映射，下一条企微消息按新 bot 重建。
- **扫码绑定企微机器人**：面板里的「扫码绑定企微机器人」用企业微信扫码即可拿到 BotID/Secret 并连上（走企微官方 CLI 在用、但未公开文档的接口，失效时面板会提示）。同一时间只绑一个，绑定后按钮变成「取消绑定」：清空插件 secrets、断开长连接、清空会话映射，下次扫码重新绑定。
- **二维码**：只在扫码期间临时显示 —— worker 把 PNG 写到 `plugin/assets/qr-<时间戳>.png`（已 gitignore），扫码成功、超时或取消后删除；也可以点「在浏览器打开」用企微的扫码页。
- **密钥**：首次启动会从本机 keychain / 环境变量接管（`WECOM_BOT_ID`、`WECOM_BOT_SECRET`），之后存进插件 secrets。也可以用面板之外的 Settings → Plugins → WeCom Connector 管理。
- **设置**：面板里只放白名单相关的四项（允许任何会话、允许的 userid、允许的群 chatid、回复未授权者）；其余调优项（会话策略、标题前缀、控制端口、超时、轮询间隔、字符上限、审计正文）在 Settings → Plugins 里。
- **暂停**：暂停时长连接保持关闭，插件仍在运行；状态栏图标默认隐藏。
- **排错**：`orca plugin logs local.wecom-connector`；审计日志 `~/.orca-wecom-connector/audit.jsonl`。

企微只允许一条长连接：启用插件前先停掉独立 daemon（`launchctl unload ~/Library/LaunchAgents/com.local.orca-wecom-connector.plist`），否则插件会显示冲突并拒绝连接。

## 备选：独立 daemon

```bash
mise install && npm install
security add-generic-password -s orca-wecom-connector -a bot-id -w '<BotID>'
security add-generic-password -s orca-wecom-connector -a bot-secret -w '<Secret>'
cp config.example.yaml ~/.orca-wecom-connector/config.yaml   # 填 allowUserIds、sessions.bot
mise run bridge                                            # 或用 launchd/com.local.orca-wecom-connector.plist
```

运行时路由表（企微会话 → Orca chat）可以随时看/改，不用重启：

```bash
mise run route -- list
mise run route -- add "group:<chatid>" <orcaSessionId>
mise run route -- rm  "group:<chatid>"
```

## 给 bot 挂企微工具

面板「连接」tab 里的「挂企微工具」等价于：

```bash
orca bot tools add "node <repo>/plugin/dist/mcp.mjs" --name wecom --bot "<bot 名>"
```

工具：`wecom_send` / `wecom_send_image` / `wecom_send_file` / `wecom_sessions` / `wecom_status`。它们通过 bridge 的本地控制接口（127.0.0.1 + token）发消息，不占第二条长连接。

## 开发

```bash
npm test                                              # 单测
node --experimental-strip-types scripts/selftest.ts <orcaSessionId> ["要发的话"]   # 假企微帧 + 真实 Orca turn
```

结构：`src/` 是与宿主无关的核心（企微客户端、Orca CLI 封装、守卫、路由、turn 编排）；`src/bridge` 是 daemon 入口；`src/mcp` 是 stdio MCP server；`plugin/` 是 Orca 插件（worker 复用同一套核心）。

## 安全

- 能 @机器人 的人等于能在本机驱动 bot：白名单留空即全部拒绝。
- 企微正文只作为数据交给 bot，连接器自身不执行任何命令（全部 `execFile` + 参数数组）。
- 密钥只走 keychain / 插件 secrets / 环境变量，不进仓库；审计日志默认不记正文。

## 发布到 Orca 插件目录

官方没有 publish 命令，也**不需要给 Orca 仓库提 PR**。步骤：

1. `orca plugin validate plugin --json` 通过，代码提交并推送到 GitHub 仓库（仓库 owner 就是插件的 publisher）。
2. 在 `plugin/orca-plugin.json` 里设好 `version`，提交后打 tag 并推送：`git tag -a v0.1.0 -m v0.1.0 && git push origin v0.1.0`。
3. 给仓库加 topic：`gh repo edit <owner>/<repo> --add-topic orca-plugin`。
4. 在 `https://www.onorca.dev/plugins/<owner>/<repo>` 查看收录状态。

注意：按 `owner/repo` 安装时 Orca 需要在**仓库根**找到 `orca-plugin.json`，而本仓库的插件在 `plugin/` 子目录。所以发布形态二选一：

- **单独开一个插件仓库**（推荐）：把 `plugin/` 的内容（manifest、`dist/`、`assets/`、`src/`）作为仓库根推上去；
- **走 catalog**：用 `orca plugin release-entry plugin --json` 生成条目（带 `source.path`），贴进某个 catalog 仓库的 `orca-catalog.json`——这一步才涉及给那个 catalog 仓库提 PR。
