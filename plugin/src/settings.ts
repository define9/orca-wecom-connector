import type { AutoBindMode, Config } from '../../src/config.ts'

export type Settings = Record<string, unknown>

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean)
  return text(value)
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function integer(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback
}

function flag(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** Plugin settings -> the same Config the daemon builds from YAML. */
export function configFromSettings(settings: Settings, stateDir: string, orcaBin: string): Config {
  const mode = text(settings.autoBind, 'off')
  const autoBind: AutoBindMode = ['off', 'default', 'bot', 'agent'].includes(mode) ? (mode as AutoBindMode) : 'off'
  const botName = text(settings.botName)
  const worktree = text(settings.worktree)
  const defaultSessionId = text(settings.defaultSessionId)
  if (autoBind === 'bot' && !botName) throw new Error('Set the Bot setting: new conversations open a chat of that bot.')
  if (autoBind === 'agent' && !worktree) throw new Error('Set the worktree setting for new chat agents.')
  if (autoBind === 'default' && !defaultSessionId) throw new Error('Set the shared session id setting.')

  return {
    orcaBin,
    allowUserIds: list(settings.allowUserIds),
    allowChatIds: list(settings.allowChatIds),
    allowAnyChat: flag(settings.allowAnyChat),
    routes: {},
    defaultSessionId: defaultSessionId || undefined,
    autoBind,
    botName: botName || undefined,
    worktree: worktree || undefined,
    agentId: 'codex',
    subjectPrefix: text(settings.subjectPrefix, '企微'),
    callerHandle: text(settings.callerHandle) || undefined,
    callerTitle: 'wecom-connector',
    stateDir,
    controlPort: integer(settings.controlPort, 8787),
    replyUnauthorized: flag(settings.replyUnauthorized),
    turnTimeoutSec: integer(settings.turnTimeoutSec, 900),
    pollIntervalMs: integer(settings.pollIntervalMs, 2000),
    maxContentChars: integer(settings.maxContentChars, 8000),
    auditFullText: flag(settings.auditFullText),
    promptTemplate: text(settings.promptTemplate),
  }
}
