import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AuditLog } from '../audit.ts'
import { loadConfig, loadSecrets } from '../config.ts'
import { authorize, conversationOf, Dedupe, Serializer } from '../guard.ts'
import { Orca } from '../orca.ts'
import { RouteStore } from '../routes.ts'
import { WeComBridge, type WeComFrame } from '../wecom.ts'
import { loadOrCreateToken, startControlApi } from './control-api.ts'
import { handleTurn } from './turn.ts'

const log = (message: string) => console.error(`[bridge] ${message}`)

function claimSingleton(stateDir: string): string {
  const pidFile = join(stateDir, 'bridge.pid')
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0)
        throw new Error(`another bridge is already running (pid ${pid}); WeCom allows one long connection per bot`)
      } catch (err) {
        if ((err as Error).message.includes('already running')) throw err
      }
    }
  }
  writeFileSync(pidFile, String(process.pid), { mode: 0o600 })
  return pidFile
}

async function main(): Promise<void> {
  const config = loadConfig()
  const secrets = loadSecrets()
  const audit = new AuditLog(config.stateDir, config.auditFullText)
  const pidFile = claimSingleton(config.stateDir)

  const orca = new Orca(config.orcaBin)
  const bridge = new WeComBridge(secrets, log)
  const routes = new RouteStore(config.stateDir, config.routes)
  const dedupe = new Dedupe()
  const serializer = new Serializer()
  const seen = new Map<string, { key: string; userId: string; chatId?: string }>()

  const onText = (frame: WeComFrame): void => {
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
        { config, orca, replier: bridge, log, routes },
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

  bridge.connect({
    onAuthenticated: () => {
      log('authenticated')
      audit.write({ event: 'wecom.authenticated' })
    },
    onText,
    onOtherMessage: (frame) => {
      const body = frame.body as { msgid?: string; msgtype?: string }
      audit.write({ event: 'drop.unsupported', msgid: body?.msgid, msgtype: body?.msgtype })
      void bridge.stream(frame, `deny-${body?.msgid ?? 'x'}`, '暂只支持文本消息（图片/文件待接入）。', true).catch(() => {})
    },
    onEnterChat: (frame) => {
      void bridge.welcome(frame, '你好，我是本机 Orca 的企业微信入口。请直接发文本消息。').catch(() => {})
    },
    onDisconnected: (reason) => {
      log(`disconnected: ${reason}`)
      audit.write({ event: 'wecom.disconnected', reason })
    },
    onReconnecting: (attempt) => log(`reconnecting (${attempt})`),
    onError: (error) => {
      log(`wecom error: ${error.message}`)
      audit.write({ event: 'wecom.error', error: error.message })
    },
  })

  const controlServer = startControlApi({
    config,
    bridge,
    token: loadOrCreateToken(config),
    routes,
    conversations: () => [...seen.values()],
    log,
  })

  const shutdown = (signal: string) => {
    log(`${signal}: shutting down`)
    bridge.disconnect()
    controlServer?.close()
    try {
      unlinkSync(pidFile)
    } catch {
      // best effort
    }
    process.exit(0)
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((err: Error) => {
  console.error(`[bridge] fatal: ${err.message}`)
  process.exit(1)
})
