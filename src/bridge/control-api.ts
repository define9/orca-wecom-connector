import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import type { Config } from '../config.ts'
import type { RouteTable } from '../routes.ts'
import type { WeComBridge } from '../wecom.ts'

export function controlTokenPath(config: Config): string {
  return join(config.stateDir, 'control-token')
}

/** Shared secret between the bridge and the MCP server; local file, owner-only. */
export function loadOrCreateToken(config: Config): string {
  const path = controlTokenPath(config)
  if (existsSync(path)) return readFileSync(path, 'utf8').trim()
  const token = randomBytes(32).toString('hex')
  writeFileSync(path, token, { mode: 0o600 })
  chmodSync(path, 0o600)
  return token
}

export interface ControlDeps {
  config: Config
  bridge: WeComBridge
  token: string
  routes?: RouteTable
  conversations: () => Array<{ key: string; userId: string; chatId?: string; sessionId?: string }>
  log: (message: string) => void
}

/** Loopback-only API so the MCP server can send WeCom messages through the one long connection. */
export function startControlApi(deps: ControlDeps): Server | undefined {
  const { config, bridge, token, log } = deps
  if (!config.controlPort) {
    log('control API disabled (controlPort = 0)')
    return undefined
  }

  const server = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      const payload = JSON.stringify(body)
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
      res.end(payload)
    }
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401, { ok: false, error: 'unauthorized' })

    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, string>) : {}
        try {
          if (req.method === 'GET' && url.pathname === '/status') {
            return reply(200, { ok: true, authenticated: bridge.isAuthenticated, connected: bridge.client.isConnected })
          }
          if (req.method === 'GET' && url.pathname === '/sessions') {
            return reply(200, { ok: true, conversations: deps.conversations() })
          }
          if (req.method === 'GET' && url.pathname === '/routes') {
            return reply(200, { ok: true, routes: deps.routes?.list() ?? [] })
          }
          if (req.method === 'POST' && url.pathname === '/send') {
            if (!body.chatId || !body.markdown) return reply(400, { ok: false, error: 'chatId and markdown are required' })
            await bridge.push(body.chatId, body.markdown)
            return reply(200, { ok: true })
          }
          if (req.method === 'POST' && (url.pathname === '/send-image' || url.pathname === '/send-file')) {
            if (!body.chatId || !body.path) return reply(400, { ok: false, error: 'chatId and path are required' })
            if (url.pathname === '/send-image') await bridge.sendImage(body.chatId, body.path)
            else await bridge.sendFile(body.chatId, body.path)
            return reply(200, { ok: true })
          }
          return reply(404, { ok: false, error: 'not found' })
        } catch (err) {
          log(`control API error: ${(err as Error).message}`)
          return reply(500, { ok: false, error: (err as Error).message })
        }
      })()
    })
  })

  server.listen(config.controlPort, '127.0.0.1', () => {
    log(`control API on http://127.0.0.1:${config.controlPort}`)
    // The MCP server finds the bridge through this file: no env, no secrets in any manifest.
    writeFileSync(
      join(config.stateDir, 'control.json'),
      JSON.stringify({ port: config.controlPort, token, pid: process.pid, startedAt: new Date().toISOString() }),
      { mode: 0o600 },
    )
  })
  return server
}
