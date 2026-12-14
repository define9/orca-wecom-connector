import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import QRCode from 'qrcode'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Server } from 'node:http'
import { AuditLog } from '../../src/audit.ts'
import { loadOrCreateToken, startControlApi } from '../../src/bridge/control-api.ts'
import { handleTurn } from '../../src/bridge/turn.ts'
import { loadConfig, type Config, type Secrets } from '../../src/config.ts'
import { authorize, conversationOf, Dedupe, Serializer } from '../../src/guard.ts'
import { Orca } from '../../src/orca.ts'
import { MemoryRouteStore, type RouteEntry } from '../../src/routes.ts'
import { tryLoadSecrets } from '../../src/secrets.ts'
import { WeComBridge, type WeComFrame } from '../../src/wecom.ts'
import { configFromSettings, type Settings } from './settings.ts'

const STATE_DIR = join(homedir(), '.orca-wecom-connector')
const ROUTES_KEY = 'routes'
const MIGRATED_KEY = 'migrated-from-daemon'
/** Set once the person unbinds, so a host keychain secret is not adopted right back. */
const UNBOUND_KEY = 'unbound'

/** The scan-to-bind endpoints the official WeCom CLI uses; they are not in the public docs. */
const QR_GENERATE_URL = 'https://work.weixin.qq.com/ai/qc/generate'
const QR_QUERY_URL = 'https://work.weixin.qq.com/ai/qc/query_result'
const QR_PAGE_URL = 'https://work.weixin.qq.com/ai/qc/gen'
const QR_SOURCE = 'wecom_cli_external'
const QR_POLL_MS = 3000
const QR_TIMEOUT_MS = 5 * 60_000

interface QrSession {
  scode: string
  authUrl: string
  pageUrl: string
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function fetchJson(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error(`企微接口返回 ${response.status}`)
  return (await response.json()) as Record<string, unknown>
}

async function createQrSession(): Promise<QrSession> {
  const plat = process.platform === 'darwin' ? 1 : process.platform === 'win32' ? 2 : 3
  const body = await fetchJson(`${QR_GENERATE_URL}?source=${QR_SOURCE}&plat=${plat}`)
  const data = (body.data ?? {}) as { scode?: string; auth_url?: string }
  if (!data.scode || !data.auth_url) throw new Error('获取二维码失败：企微没有返回 scode / auth_url')
  return {
    scode: data.scode,
    authUrl: data.auth_url,
    pageUrl: `${QR_PAGE_URL}?source=${QR_SOURCE}&scode=${data.scode}`,
  }
}

function resolveOrcaBin(): string {
  if (process.env.ORCA_BIN) return process.env.ORCA_BIN
  for (const candidate of ['/opt/homebrew/bin/orca', '/usr/local/bin/orca']) {
    if (existsSync(candidate)) return candidate
  }
  return 'orca'
}

/** Another process holding the one WeCom long connection would kick us and be kicked back. */
function otherBridgePid(): number | undefined {
  const file = join(STATE_DIR, 'bridge.pid')
  if (!existsSync(file)) return undefined
  const pid = Number(readFileSync(file, 'utf8').trim())
  if (!pid || pid === process.pid) return undefined
  try {
    process.kill(pid, 0)
    return pid
  } catch {
    return undefined
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const call = orca.host.call as unknown as (method: string, params?: unknown) => Promise<unknown>
  const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)))
  const mcpPath = join(pluginDir, 'dist', 'mcp.mjs')
  const log = (message: string) => orca.log(message)
  const dedupe = new Dedupe()
  const serializer = new Serializer()
  const seen = new Map<string, { key: string; userId: string; chatId?: string }>()

  let config: Config | undefined
  let routes = new MemoryRouteStore()
  let orcaCli = new Orca(resolveOrcaBin())
  let bridge: WeComBridge | undefined
  let control: Server | undefined
  let audit = new AuditLog(STATE_DIR)
  let statusText = 'starting'
  let lastError: string | undefined
  /** Whether the plugin secrets hold a WeCom bot; the cached copy for `status` events. */
  let credentials = false
  /** Bumped to stop a scan that is still being polled. */
  let qrToken = 0
  /** The PNG the panel shows while a scan is open; it is removed when the scan ends. */
  let qrImage: string | undefined
  /** True while the focused workspace is the home of the bot this connector is bound to. */
  let inBotWorkspace = false
  let focusedWorkspace: string | null = null
  let focusedIsBot = false
  let botNames: string[] = []
  let botsFetchedAt = 0

  /** Bot names from Orca, cached briefly: the panel lists them and the scope check needs them. */
  const refreshBots = async (): Promise<string[]> => {
    if (botNames.length > 0 && Date.now() - botsFetchedAt < 30_000) return botNames
    try {
      const result = await orcaCli.json<{ bots?: Array<{ name?: string }> }>(['bot', 'list'])
      botNames = (result.bots ?? []).map((bot) => bot.name).filter((name): name is string => Boolean(name))
      botsFetchedAt = Date.now()
    } catch (err) {
      log(`could not list bots: ${(err as Error).message}`)
    }
    return botNames
  }

  const post = (event: string, payload: JsonValue): void => {
    try {
      orca.panels.post(event, payload)
    } catch {
      // No panel open, or the frame is gone.
    }
  }

  const persistRoutes = (entries: Record<string, RouteEntry>): void => {
    void call('storage.set', { key: ROUTES_KEY, value: entries })
  }

  const scope = (): { inBotWorkspace: boolean; focusedWorkspace: string | null; bot: string | null; focusedIsBot: boolean } => ({
    inBotWorkspace,
    focusedWorkspace,
    bot: config?.botName ?? null,
    focusedIsBot,
  })

  /** State for the panel; the status bar item stays declared (it keeps the worker alive) but hidden. */
  const status = async (text: string, _tone: string, tooltip: string, _icon = 'plug'): Promise<void> => {
    statusText = text
    post('status', {
      status: text,
      bot: config?.botName ?? null,
      autoBind: config?.autoBind ?? null,
      lastError: lastError ?? null,
      credentials,
    })
    try {
      await call('statusBar.update', { id: 'wecom', visible: false })
    } catch (err) {
      log(`statusBar.update failed: ${(err as Error).message}`)
    }
  }

  const notify = async (title: string, body?: string): Promise<void> => {
    try {
      await call('notifications.show', { title, body })
    } catch {
      // Notifications are best effort.
    }
  }

  const readSettings = async (): Promise<Settings> => {
    await adoptDaemonSettings()
    const result = (await call('settings.get', {})) as { settings?: Settings }
    return result?.settings ?? {}
  }

  /** First run only: take over what the standalone daemon used, so nothing has to be retyped. */
  const adoptDaemonSettings = async (): Promise<void> => {
    try {
      if (((await call('storage.get', { key: MIGRATED_KEY })) as { value?: unknown })?.value) return
      const path = join(STATE_DIR, 'config.yaml')
      if (!existsSync(path)) return
      const host = loadConfig(path)
      const pairs: Array<[string, unknown]> = [
        ['botName', host.botName ?? ''],
        ['autoBind', host.autoBind],
        ['allowUserIds', host.allowUserIds.join('\n')],
        ['allowChatIds', host.allowChatIds.join('\n')],
        ['allowAnyChat', host.allowAnyChat],
        ['replyUnauthorized', host.replyUnauthorized],
        ['defaultSessionId', host.defaultSessionId ?? ''],
        ['worktree', host.worktree ?? ''],
        ['callerHandle', host.callerHandle ?? ''],
        ['subjectPrefix', host.subjectPrefix],
        ['controlPort', host.controlPort],
        ['turnTimeoutSec', host.turnTimeoutSec],
        ['pollIntervalMs', host.pollIntervalMs],
        ['maxContentChars', host.maxContentChars],
        ['auditFullText', host.auditFullText],
      ]
      for (const [key, value] of pairs) await call('settings.set', { key, value })
      await call('storage.set', { key: MIGRATED_KEY, value: new Date().toISOString() })
      log('adopted the daemon configuration from config.yaml into plugin settings')
    } catch (err) {
      log(`could not adopt the daemon configuration: ${(err as Error).message}`)
    }
  }

  const adoptDaemonRoutes = async (): Promise<Record<string, RouteEntry>> => {
    const file = join(STATE_DIR, 'routes.json')
    if (!existsSync(file)) return {}
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { routes?: Record<string, RouteEntry> }
      return parsed.routes ?? {}
    } catch {
      return {}
    }
  }

  const readSecrets = async (): Promise<Secrets | undefined> => {
    const botId = ((await call('secrets.get', { key: 'botId' })) as { value?: string | null })?.value
    const botSecret = ((await call('secrets.get', { key: 'botSecret' })) as { value?: string | null })?.value
    if (botId && botSecret) return { botId, botSecret }
    // Unbound on purpose: a secret left in the keychain or the environment must not come back.
    if (((await call('storage.get', { key: UNBOUND_KEY })) as { value?: unknown })?.value === true) return undefined
    // First run: adopt what the daemon used (keychain or environment), then keep it in plugin secrets.
    const host = tryLoadSecrets()
    if (!host) return undefined
    await call('secrets.set', { key: 'botId', value: host.botId })
    await call('secrets.set', { key: 'botSecret', value: host.botSecret })
    log('adopted the WeCom credentials found on the host into plugin secrets')
    return host
  }

  const hasCredentials = async (): Promise<boolean> => {
    const botId = ((await call('secrets.get', { key: 'botId' })) as { value?: string | null })?.value
    const botSecret = ((await call('secrets.get', { key: 'botSecret' })) as { value?: string | null })?.value
    return Boolean(botId && botSecret)
  }

  /** Routes point at chats of the previous bot: start clean, the next message rebinds. */
  const clearRoutes = async (): Promise<void> => {
    routes = new MemoryRouteStore({}, persistRoutes)
    await call('storage.set', { key: ROUTES_KEY, value: {} })
    post('routes', { routes: [] })
  }

  const cancelQr = (): void => {
    qrToken += 1
    clearQrImage()
  }

  /** The panel draws a PNG from the plugin folder, so each scan gets its own file name. */
  const writeQrImage = async (authUrl: string): Promise<string> => {
    const png = await QRCode.toBuffer(authUrl, { type: 'png', margin: 1, width: 320, errorCorrectionLevel: 'M' })
    const relative = `assets/qr-${Date.now()}.png`
    mkdirSync(join(pluginDir, 'assets'), { recursive: true })
    writeFileSync(join(pluginDir, relative), png)
    qrImage = relative
    return relative
  }

  function clearQrImage(): void {
    if (!qrImage) return
    try {
      rmSync(join(pluginDir, qrImage), { force: true })
    } catch {
      // The scan is over either way; a leftover file only costs a few kilobytes.
    }
    qrImage = undefined
  }

  /** Polls until the person confirms the scan, then stores the bot and reconnects. */
  const pollQr = async (session: QrSession, token: number): Promise<void> => {
    const deadline = Date.now() + QR_TIMEOUT_MS
    let failures = 0
    while (token === qrToken && Date.now() < deadline) {
      let body: Record<string, unknown>
      try {
        body = await fetchJson(`${QR_QUERY_URL}?scode=${encodeURIComponent(session.scode)}`)
      } catch (err) {
        // One flaky poll is not a failed scan; a few in a row are.
        failures += 1
        if (failures >= 3) throw err
        await sleep(QR_POLL_MS)
        continue
      }
      failures = 0
      if (token !== qrToken) return
      const data = (body.data ?? {}) as { status?: string; bot_info?: { botid?: string; secret?: string } }
      if (data.status === 'success') {
        const botId = data.bot_info?.botid
        const secret = data.bot_info?.secret
        if (!botId || !secret) throw new Error('扫码成功，但企微没有返回 BotID / Secret')
        clearQrImage()
        await call('secrets.set', { key: 'botId', value: botId })
        await call('secrets.set', { key: 'botSecret', value: secret })
        await call('storage.set', { key: UNBOUND_KEY, value: false })
        credentials = true
        seen.clear()
        await clearRoutes()
        post('qr', { state: 'success', message: '扫码成功，已绑定并重新连接。' })
        await start()
        return
      }
      await sleep(QR_POLL_MS)
    }
    if (token === qrToken) {
      clearQrImage()
      post('qr', { state: 'failed', message: '二维码已过期（5 分钟内没有完成扫码），请重新获取。' })
    }
  }

  const stop = (): void => {
    bridge?.disconnect()
    bridge = undefined
    control?.close()
    control = undefined
  }

  const onText = (frame: WeComFrame): void => {
    if (!config || !bridge) return
    const body = frame.body as {
      msgid?: string
      from?: { userid?: string }
      chattype?: 'single' | 'group'
      chatid?: string
      text?: { content?: string }
    }
    const text = body?.text?.content ?? ''
    const conversation = conversationOf({
      from: { userid: body?.from?.userid ?? '' },
      chattype: body?.chattype === 'group' ? 'group' : 'single',
      chatid: body?.chatid,
    })
    const base = { msgid: body?.msgid, conversation: conversation.key, userId: conversation.userId }
    seen.set(conversation.key, { key: conversation.key, userId: conversation.userId, chatId: conversation.chatId })

    if (!body?.msgid || !dedupe.accept(body.msgid)) {
      audit.write({ event: 'drop.duplicate', ...base })
      return
    }
    const decision = authorize(config, conversation)
    if (!decision.ok) {
      audit.write({ event: 'drop.unauthorized', ...base, reason: decision.reason })
      if (config.replyUnauthorized) {
        void bridge.stream(frame, `deny-${body.msgid}`, '⛔ 该会话未在白名单内，已拒绝。', true).catch(() => {})
      }
      return
    }
    if (!routes.get(conversation.key) && config.autoBind === 'off') {
      audit.write({ event: 'drop.unrouted', ...base })
      void bridge.stream(frame, `deny-${body.msgid}`, '⛔ 该会话尚未绑定 Orca 目标。', true).catch(() => {})
      return
    }

    const task = serializer.run(conversation.key, async () => {
      audit.write({ event: 'turn.start', ...base, text: audit.text(text) })
      const outcome = await handleTurn(
        { config: config as Config, orca: orcaCli, replier: bridge as WeComBridge, log, routes },
        {
          frame,
          conversationKey: conversation.key,
          fromUserId: conversation.userId,
          chatType: conversation.chatType,
          chatId: conversation.chatId,
          text,
        },
      )
      audit.write({
        event: 'turn.end',
        ...base,
        sessionId: outcome.sessionId,
        created: outcome.created,
        status: outcome.status,
        requestId: outcome.requestId,
        error: outcome.error,
      })
    })
    if (!task) {
      audit.write({ event: 'drop.queue_full', ...base })
      void bridge.stream(frame, `deny-${body.msgid}`, '⏳ 当前会话排队已满，请稍后再试。', true).catch(() => {})
      return
    }
    task.catch((err: Error) => {
      log(`turn crashed: ${err.message}`)
      audit.write({ event: 'turn.error', ...base, error: err.message })
    })
  }

  const start = async (): Promise<void> => {
    stop()
    lastError = undefined
    let settings: Settings
    try {
      settings = await readSettings()
      config = configFromSettings(settings, STATE_DIR, resolveOrcaBin())
      orcaCli = new Orca(config.orcaBin)
    } catch (err) {
      lastError = (err as Error).message
      await status('企微 未配置', 'warning', lastError, 'settings')
      log(`not configured: ${lastError}`)
      return
    }
    audit = new AuditLog(STATE_DIR, config.auditFullText)
    credentials = await hasCredentials()

    if (settings.paused === true) {
      await status('企微 已暂停', 'neutral', '已暂停：长连接保持关闭（点状态栏或 Cmd+Shift+W 恢复）', 'pause')
      log('paused: the WeCom connection stays closed')
      return
    }

    const secrets = await readSecrets()
    if (!secrets) {
      lastError = '还没有绑定企微机器人：在下面点「扫码绑定企微机器人」，用企业微信扫码即可。'
      await status('企微 未绑定', 'warning', lastError, 'settings')
      log(lastError)
      return
    }
    const other = otherBridgePid()
    if (other) {
      lastError = `Another bridge (pid ${other}) already holds the WeCom connection. Stop it, then run WeCom: Reconnect.`
      await status('企微 冲突', 'danger', lastError, 'error')
      log(lastError)
      return
    }

    bridge = new WeComBridge(secrets, log)
    bridge.connect({
      onAuthenticated: () => {
        void status('企微 已连接', 'success', '企业微信长连接已鉴权')
        audit.write({ event: 'wecom.authenticated' })
      },
      onText,
      onOtherMessage: (frame) => {
        const body = frame.body as { msgid?: string; msgtype?: string }
        audit.write({ event: 'drop.unsupported', msgid: body?.msgid, msgtype: body?.msgtype })
        void bridge?.stream(frame, `deny-${body?.msgid ?? 'x'}`, '暂只支持文本消息（图片/文件待接入）。', true).catch(() => {})
      },
      onEnterChat: (frame) => {
        void bridge?.welcome(frame, '你好，我是本机 Orca 的企业微信入口。请直接发文本消息。').catch(() => {})
      },
      onDisconnected: (reason) => {
        void status('企微 已断开', 'warning', reason, 'warning')
        audit.write({ event: 'wecom.disconnected', reason })
      },
      onReconnecting: (attempt) => {
        void status(`企微 重连 ${attempt}`, 'warning', '正在重连企业微信', 'refresh')
      },
      onError: (error) => {
        lastError = error.message
        audit.write({ event: 'wecom.error', error: error.message })
      },
    })
    control = startControlApi({
      config,
      bridge,
      token: loadOrCreateToken(config),
      routes,
      conversations: () => [...seen.values()],
      log,
    })
  }

  orca.commands.register('wecom.status', () => {
    const lines = [
      `status: ${statusText}`,
      config ? `bot: ${config.botName ?? '-'} · autoBind: ${config.autoBind}` : 'not configured',
      `routes: ${routes.list().length}`,
      lastError ? `last error: ${lastError}` : '',
    ].filter(Boolean)
    void notify('WeCom connector', lines.join(' | '))
    return lines.join('\n')
  })

  orca.commands.register('wecom.reconnect', async () => {
    await start()
    return `WeCom connector: ${statusText}`
  })

  orca.commands.register('wecom.toggle', async () => {
    const paused = await toggle()
    return paused ? 'WeCom connector paused.' : 'WeCom connector resumed.'
  })

  const toggle = async (): Promise<boolean> => {
    const settings = await readSettings()
    const paused = settings.paused === true
    await call('settings.set', { key: 'paused', value: !paused })
    await start()
    return !paused
  }

  orca.commands.register('wecom.attach-bot', async () => {
    if (!config?.botName) return 'Set the Bot setting first.'
    await orcaCli.json(['bot', 'tools', 'add', `node ${mcpPath}`, '--name', 'wecom', '--bot', config.botName])
    return `Attached the WeCom tool to ${config.botName}.`
  })

  // The same two actions through the panel bridge, so they can also be triggered from the CLI
  // (`orca plugin dev request plugin status`), which starts the worker when it is idle.
  orca.panels.handle('status', async () => {
    return {
      status: statusText,
      bot: config?.botName ?? null,
      autoBind: config?.autoBind ?? null,
      routes: routes.list().length,
      lastError: lastError ?? null,
      credentials: await hasCredentials(),
    }
  })
  orca.panels.handle('reconnect', async () => {
    await start()
    return { status: statusText, lastError: lastError ?? null }
  })
  orca.panels.handle('toggle', async () => {
    const paused = await toggle()
    return { paused, status: statusText }
  })
  orca.panels.handle('routes', async () => ({ routes: routes.list() }))
  orca.panels.handle('scope', async () => scope())
  orca.panels.handle('settings', async () => {
    const result = (await call('settings.get', {})) as { settings?: Record<string, unknown> }
    return { settings: result?.settings ?? {} }
  })
  orca.panels.handle('set-setting', async (input) => {
    const { key, value } = (input ?? {}) as { key?: string; value?: unknown }
    if (!key) throw new Error('key is required')
    await call('settings.set', { key, value })
    return { ok: true }
  })
  orca.panels.handle('bots', async () => {
    const names = await refreshBots()
    return { bots: names.map((name) => ({ name, bound: name === config?.botName })) }
  })
  orca.panels.handle('bind-bot', async (input) => {
    const name = (input as { name?: string | null } | null)?.name ?? null
    await call('settings.set', { key: 'botName', value: name ?? '' })
    await call('settings.set', { key: 'autoBind', value: name ? 'bot' : 'off' })
    await clearRoutes()
    await start()
    const names = await refreshBots()
    return { bot: name, bots: names.map((bot) => ({ name: bot, bound: bot === name })), scope: scope() }
  })
  /** Scan-to-bind: hand the panel a QR of the WeCom login session and poll for the bot behind it. */
  orca.panels.handle('qr-start', async () => {
    cancelQr()
    const session = await createQrSession()
    const image = await writeQrImage(session.authUrl)
    const token = qrToken
    void pollQr(session, token).catch((err: Error) => {
      if (token === qrToken) {
        clearQrImage()
        post('qr', { state: 'failed', message: `扫码绑定失败：${err.message}` })
      }
      log(`scan-to-bind failed: ${err.message}`)
    })
    return { image, pageUrl: session.pageUrl }
  })
  orca.panels.handle('qr-cancel', async () => {
    cancelQr()
    return { ok: true }
  })
  /** Forget the WeCom bot: the long connection closes until the next scan. */
  orca.panels.handle('unbind', async () => {
    cancelQr()
    await call('secrets.delete', { key: 'botId' })
    await call('secrets.delete', { key: 'botSecret' })
    await call('storage.set', { key: UNBOUND_KEY, value: true })
    credentials = false
    seen.clear()
    await clearRoutes()
    await start()
    return { bound: false, status: statusText, message: '已取消绑定，企微长连接已断开。' }
  })
  orca.panels.handle('attach-bot', async () => {
    if (!config?.botName) return { message: '先在设置里填 Bot。' }
    await orcaCli.json(['bot', 'tools', 'add', `node ${mcpPath}`, '--name', 'wecom', '--bot', config.botName])
    return { message: `已把企微工具挂到 ${config.botName}。` }
  })

  const subscribe = (orca.settings as unknown as { onDidChange?: (handler: () => void) => void }).onDidChange
  if (typeof subscribe === 'function') {
    let pending: NodeJS.Timeout | undefined
    subscribe.call(orca.settings, () => {
      clearTimeout(pending)
      pending = setTimeout(() => void start(), 500)
    })
  }

  void (async () => {
    try {
      const stored = ((await call('storage.get', { key: ROUTES_KEY })) as { value?: Record<string, RouteEntry> | null })?.value
      const seed = stored && Object.keys(stored).length > 0 ? stored : await adoptDaemonRoutes()
      routes = new MemoryRouteStore(seed, persistRoutes)
      if (!stored && Object.keys(seed).length > 0) log(`adopted ${Object.keys(seed).length} route(s) from routes.json`)
    } catch (err) {
      log(`could not read stored routes: ${(err as Error).message}`)
    }
    await start()
  })()

  // The panel only makes sense next to the bot this connector is bound to.
  orca.events.on('workspace.changed', (payload) => {
    const context = (payload as { context?: { displayName?: string } | null }).context ?? null
    focusedWorkspace = context?.displayName ?? null
    inBotWorkspace = Boolean(config?.botName) && context?.displayName === config?.botName
    post('scope', scope())
    void refreshBots().then((names) => {
      focusedIsBot = focusedWorkspace !== null && names.includes(focusedWorkspace)
      post('scope', scope())
    })
  })
}
