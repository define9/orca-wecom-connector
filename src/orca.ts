import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export class OrcaError extends Error {
  readonly code: string
  readonly detail?: unknown

  constructor(
    message: string,
    code: string,
    detail?: unknown,
  ) {
    super(message)
    this.name = 'OrcaError'
    this.code = code
    this.detail = detail
  }
}

interface Envelope<T> {
  ok: boolean
  result?: T
  error?: { code?: string; message?: string; data?: unknown }
}

export interface AgentEntry {
  kind: string
  role?: 'user' | 'assistant'
  text?: string
}

export interface AgentRead {
  orcaSessionId: string
  kind: string
  entries: AgentEntry[]
  state?: string
}

export interface SendReceipt {
  status: string
  receipt: { requestId?: string; delivery?: string; orcaSessionId?: string }
  mutation?: { requestId?: string }
}

export interface WaitResult {
  requestId: string
  orcaSessionId?: string
  status: 'done' | 'shared' | 'timed_out' | 'unproven' | 'fenced' | 'refused' | string
  turn?: string
  outcome?: string
}

export interface AgentSummary {
  orcaSessionId: string
  kind: string
  agent: string
  state: string
  workspace?: string
  repo?: string
  title?: string
  lastAssistantMessage?: string
}

export interface BotChat {
  id: string
  title?: string
  lastActivityAt?: number
  home?: boolean
  closed?: boolean
}

export interface LaunchOutcome {
  outcome?: { kind?: string; sessionId?: string }
}

export interface TerminalInfo {
  terminal?: { handle?: string; title?: string }
}

/** Everything goes through execFile with an argument array: no shell, no interpolation of message text. */
export class Orca {
  private readonly bin: string

  constructor(bin = 'orca') {
    this.bin = bin
  }

  async json<T>(args: string[], timeoutMs = 120_000): Promise<T> {
    let stdout: string
    try {
      const res = await run(this.bin, [...args, '--json'], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })
      stdout = res.stdout
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message: string }
      if (e.stdout) stdout = e.stdout
      else throw new OrcaError(`orca ${args.join(' ')} failed: ${e.stderr?.trim() || e.message}`, 'exec_failed')
    }
    let parsed: Envelope<T>
    try {
      parsed = JSON.parse(stdout) as Envelope<T>
    } catch {
      throw new OrcaError(`orca ${args.join(' ')} returned non-JSON output`, 'bad_output', stdout.slice(0, 400))
    }
    if (!parsed.ok || parsed.result === undefined) {
      throw new OrcaError(parsed.error?.message ?? `orca ${args.join(' ')} failed`, parsed.error?.code ?? 'unknown', parsed.error?.data)
    }
    return parsed.result
  }

  async version(): Promise<string | undefined> {
    try {
      const res = await run(this.bin, ['--version'], { timeout: 15_000 })
      return res.stdout.trim() || undefined
    } catch {
      return undefined
    }
  }

  listAgents(): Promise<AgentSummary[]> {
    return this.json<{ agents: AgentSummary[] }>(['agent', 'list']).then((r) => r.agents ?? [])
  }

  send(sessionId: string, text: string): Promise<SendReceipt> {
    return this.json<SendReceipt>(['agent', 'send', sessionId, text])
  }

  wait(requestId: string, timeoutSec: number): Promise<WaitResult> {
    // `orca agent wait --timeout` accepts at most 600 seconds.
    const clamped = Math.max(1, Math.min(timeoutSec, 600))
    return this.json<WaitResult>(['agent', 'wait', requestId, '--timeout', String(clamped)], (clamped + 30) * 1000)
  }

  read(sessionId: string, limit = 100): Promise<AgentRead> {
    // `orca agent read --limit` accepts at most 100.
    return this.json<AgentRead>(['agent', 'read', sessionId, '--limit', String(Math.min(limit, 100))])
  }

  botChats(botName: string): Promise<BotChat[]> {
    return this.json<{ chats: BotChat[] }>(['bot', 'chats', '--bot', botName]).then((r) => r.chats ?? [])
  }

  /**
   * Opens a new chat of a bot by asking it one question. A process that is not itself an Orca
   * agent must pass its own terminal handle, or Orca refuses with "Could not determine the
   * calling terminal".
   */
  askBotNewChat(botName: string, subject: string, body: string, fromHandle: string): Promise<unknown> {
    return this.json<unknown>([
      'orchestration',
      'send',
      '--from',
      fromHandle,
      '--to',
      `bot:${botName}`,
      '--chat',
      'new',
      '--type',
      'question',
      '--subject',
      subject,
      '--body',
      body,
    ])
  }

  launchChat(agent: string, worktree: string, prompt: string): Promise<LaunchOutcome> {
    return this.json<LaunchOutcome>(['agent', 'launch', '--agent', agent, '--surface', 'chat', '--worktree', worktree, '--prompt', prompt])
  }

  createTerminal(title: string): Promise<TerminalInfo> {
    return this.json<TerminalInfo>(['terminal', 'create', '--title', title])
  }
}

/** Text of the last assistant message at or after `fromIndex` (entries before it belong to earlier turns). */
export function lastAssistantText(read: AgentRead, fromIndex: number): string | undefined {
  for (let i = read.entries.length - 1; i >= fromIndex; i -= 1) {
    const entry = read.entries[i]
    if (entry.kind === 'message' && entry.role === 'assistant' && entry.text) return entry.text
  }
  return undefined
}

/**
 * Where the current turn's answer starts: right after the user entry holding the prompt we
 * sent. When that prompt is not in the transcript yet, nothing of this turn can be an answer,
 * so the end of the transcript is returned.
 */
export function answerStart(read: AgentRead, prompt: string): number {
  for (let i = read.entries.length - 1; i >= 0; i -= 1) {
    const entry = read.entries[i]
    if (entry.kind === 'message' && entry.role === 'user' && entry.text === prompt) return i + 1
  }
  return read.entries.length
}
