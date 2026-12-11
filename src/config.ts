import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'

const DEFAULT_STATE_DIR = join(homedir(), '.orca-wecom-connector')

/** How a conversation that has no route yet gets an Orca session. */
export type AutoBindMode = 'off' | 'default' | 'bot' | 'agent'

export interface Config {
  orcaBin: string
  /** Fail closed: an empty list rejects everyone. */
  allowUserIds: string[]
  allowChatIds: string[]
  /** When true, any group/DM is accepted as long as the sender's userid is allow-listed. */
  allowAnyChat: boolean
  /** Static seed routes; the live table is <stateDir>/routes.json. */
  routes: Record<string, string>
  /** Used by autoBind "default", and as the fallback when a route is gone. */
  defaultSessionId?: string
  autoBind: AutoBindMode
  /** autoBind "bot": which bot opens a new chat for each new conversation. */
  botName?: string
  /** autoBind "agent": worktree selector for `orca agent launch --surface chat`. */
  worktree?: string
  /** Agent id for autoBind "agent". */
  agentId: string
  /** Title prefix for chats the connector creates. */
  subjectPrefix: string
  /** Caller identity for `orca orchestration send`. Unset: the bridge keeps its own terminal. */
  callerHandle?: string
  /** Title of that terminal. */
  callerTitle: string
  stateDir: string
  /** Local control API for the MCP server. 0 disables it. */
  controlPort: number
  /** Answer an unauthorized sender with a short notice instead of staying silent. */
  replyUnauthorized: boolean
  /** How long one Orca turn may run before the connector gives up streaming. */
  turnTimeoutSec: number
  /** How often the transcript is polled for streaming updates. */
  pollIntervalMs: number
  /** Hard cap on the WeCom text handed to the agent. */
  maxContentChars: number
  /** Write full message text into the audit log. Off by default. */
  auditFullText: boolean
  /** Wraps the WeCom text before it reaches the agent. Empty sends the text as is. */
  promptTemplate: string
}

function expandHome(path: string): string {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

export function defaultConfigPath(): string {
  return process.env.ORCA_WECOM_CONFIG ?? join(DEFAULT_STATE_DIR, 'config.yaml')
}

function section(raw: Record<string, unknown>, name: string): Record<string, unknown> {
  const value = raw[name]
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`config: ${field} must be a list of strings`)
  }
  return value as string[]
}

export function loadConfig(path = defaultConfigPath()): Config {
  const raw: unknown = existsSync(path)
    ? path.endsWith('.json')
      ? JSON.parse(readFileSync(path, 'utf8'))
      : parse(readFileSync(path, 'utf8'))
    : {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`config: ${path} must be a mapping`)
  const doc = raw as Record<string, unknown>

  const security = section(doc, 'security')
  const sessions = section(doc, 'sessions')
  const runtime = section(doc, 'runtime')
  const stateDir = expandHome(String(runtime.stateDir ?? DEFAULT_STATE_DIR))
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  const autoBind = String(sessions.autoBind ?? 'off') as AutoBindMode
  if (!['off', 'default', 'bot', 'agent'].includes(autoBind)) {
    throw new Error('config: sessions.autoBind must be one of off | default | bot | agent')
  }

  const routes = sessions.routes ?? {}
  if (typeof routes !== 'object' || routes === null || Array.isArray(routes)) {
    throw new Error('config: sessions.routes must be a mapping of conversation key -> session id')
  }

  const config: Config = {
    orcaBin: String(doc.orcaBin ?? process.env.ORCA_BIN ?? 'orca'),
    allowUserIds: stringList(security.allowUserIds, 'security.allowUserIds'),
    allowChatIds: stringList(security.allowChatIds, 'security.allowChatIds'),
    allowAnyChat: security.allowAnyChat === true,
    routes: routes as Record<string, string>,
    defaultSessionId: sessions.defaultSessionId ? String(sessions.defaultSessionId) : undefined,
    autoBind,
    botName: sessions.bot ? String(sessions.bot) : undefined,
    worktree: sessions.worktree ? String(sessions.worktree) : undefined,
    agentId: String(sessions.agent ?? 'codex'),
    subjectPrefix: String(sessions.subjectPrefix ?? '企微'),
    callerHandle: sessions.callerHandle ? String(sessions.callerHandle) : undefined,
    callerTitle: String(sessions.callerTitle ?? 'wecom-connector'),
    stateDir,
    controlPort: Number(runtime.controlPort ?? 8787),
    replyUnauthorized: security.replyUnauthorized === true,
    turnTimeoutSec: Number(runtime.turnTimeoutSec ?? 900),
    pollIntervalMs: Number(runtime.pollIntervalMs ?? 2000),
    maxContentChars: Number(runtime.maxContentChars ?? 8000),
    auditFullText: runtime.auditFullText === true,
    promptTemplate: typeof sessions.promptTemplate === 'string' ? sessions.promptTemplate : '',
  }

  if (config.autoBind === 'bot' && !config.botName) throw new Error('config: sessions.bot is required when autoBind is "bot"')
  if (config.autoBind === 'agent' && !config.worktree) {
    throw new Error('config: sessions.worktree is required when autoBind is "agent"')
  }
  if (config.autoBind === 'default' && !config.defaultSessionId) {
    throw new Error('config: sessions.defaultSessionId is required when autoBind is "default"')
  }
  return config
}

export { loadSecrets, tryLoadSecrets } from './secrets.ts'
export type { Secrets } from './secrets.ts'
