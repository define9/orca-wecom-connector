import type { Config } from '../config.ts'
import { CallerHandle } from '../caller.ts'
import { answerStart, lastAssistantText, Orca, type WaitResult } from '../orca.ts'
import { buildPrompt } from '../prompt.ts'
import type { RouteTable } from '../routes.ts'
import { createAgentChat, createBotChat } from '../session.ts'
import { newStreamId, type Replier, type WeComFrame } from '../wecom.ts'

export interface TurnInput {
  frame: WeComFrame
  /** "group:<chatid>" or "single:<userid>". */
  conversationKey: string
  fromUserId: string
  chatType: 'single' | 'group'
  chatId?: string
  text: string
}

export type TurnStatus = 'done' | 'timeout' | 'refused' | 'fenced' | 'unproven' | 'shared' | 'error'

export interface TurnOutcome {
  status: TurnStatus
  requestId?: string
  finalText?: string
  error?: string
  sessionId?: string
  /** The routed chat no longer exists; the caller may rebind and continue on the same stream. */
  stale?: boolean
  /** True when this turn opened a new Orca chat for the conversation. */
  created?: boolean
}

export interface TurnDeps {
  config: Config
  orca: Orca
  replier: Replier
  log: (message: string) => void
  sleep?: (ms: number) => Promise<void>
  routes?: RouteTable
  caller?: CallerHandle
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const PLACEHOLDER = '⏳ 已收到，正在处理…'

/**
 * One WeCom message -> one Orca turn -> streamed back on the frame that woke us.
 * A conversation that has no route yet gets its own chat first (autoBind), so a new group
 * needs no configuration at all.
 */
export async function handleTurn(deps: TurnDeps, input: TurnInput, retried = false, stream?: { id: string }): Promise<TurnOutcome> {
  const { config, routes } = deps
  const sleep = deps.sleep ?? defaultSleep
  // One stream for the whole exchange, so a rebind never shows up as a second message.
  const streamId = stream?.id ?? newStreamId()
  if (!stream) await safeStream(deps, input.frame, streamId, PLACEHOLDER, false)

  const sessionId = routes?.get(input.conversationKey) ?? (config.autoBind === 'default' ? config.defaultSessionId : undefined)
  if (sessionId) {
    const outcome = await runTurn(deps, { ...input, sessionId, streamId, placeholderSent: true })
    // The chat is gone (deleted, or Orca no longer knows it): forget the route and start over on
    // the same stream, without telling the person about the internal failure.
    if (!retried && outcome.stale) {
      deps.log(`route ${input.conversationKey} -> ${sessionId} is stale (${outcome.error}); rebinding`)
      routes?.remove(input.conversationKey)
      return handleTurn(deps, input, true, { id: streamId })
    }
    return outcome
  }

  if (config.autoBind === 'bot' || config.autoBind === 'agent') {
    const prompt = buildPrompt(input, config.maxContentChars, config.promptTemplate)
    const subject = `${config.subjectPrefix}-${input.chatType === 'group' ? `群${input.chatId ?? ''}` : input.fromUserId}`
    try {
      const created =
        config.autoBind === 'bot'
          ? await createBotChat(
              deps.orca,
              config.botName as string,
              subject,
              deps.caller ?? new CallerHandle(config.stateDir, deps.orca, config.callerTitle, config.callerHandle),
              deps.log,
              sleep,
            )
          : await createAgentChat(deps.orca, config.agentId, config.worktree as string, prompt)
      routes?.set(input.conversationKey, created.sessionId, 'auto', created.label)
      deps.log(`bound ${input.conversationKey} -> ${created.sessionId} (${created.label})`)
      if (config.autoBind === 'bot') {
        // The real message goes through the normal path: its answer lands in the transcript.
        const outcome = await runTurn(deps, { ...input, sessionId: created.sessionId, streamId, placeholderSent: true })
        return { ...outcome, created: true }
      }
      const outcome = await followTurn(deps, { frame: input.frame, sessionId: created.sessionId, streamId })
      return { ...outcome, sessionId: created.sessionId, created: true }
    } catch (err) {
      const message = (err as Error).message
      deps.log(`auto-bind failed: ${message}`)
      await safeStream(deps, input.frame, streamId, `⚠️ 无法为该会话创建 Orca 会话：${message}`, true)
      return { status: 'error', error: message }
    }
  }

  await safeStream(deps, input.frame, streamId, '⛔ 该会话尚未绑定 Orca 目标。', true)
  return { status: 'error', error: 'unrouted' }
}

/** The normal path: the conversation already has a chat, so send, wait and stream the answer. */
export async function runTurn(
  deps: TurnDeps,
  input: TurnInput & { sessionId: string; streamId?: string; placeholderSent?: boolean },
): Promise<TurnOutcome> {
  const { config, orca, replier, log } = deps
  const sleep = deps.sleep ?? defaultSleep
  const streamId = input.streamId ?? newStreamId()
  const frame = input.frame
  const chatId = input.chatType === 'group' ? input.chatId : input.fromUserId

  if (!input.placeholderSent) await safeStream(deps, frame, streamId, PLACEHOLDER, false)

  const prompt = buildPrompt(input, config.maxContentChars, config.promptTemplate)

  let requestId: string | undefined
  try {
    const receipt = await orca.send(input.sessionId, prompt)
    requestId = receipt.receipt?.requestId ?? receipt.mutation?.requestId
  } catch (err) {
    const message = (err as Error).message
    if (isStaleSession(message)) {
      // Not the person's problem: leave the stream open so the caller can rebind silently.
      log(`session ${input.sessionId} is gone: ${message}`)
      return { status: 'error', error: message, stale: true, sessionId: input.sessionId }
    }
    log(`send failed: ${message}`)
    await safeStream(deps, frame, streamId, `⚠️ 无法转交给 Orca：${message}`, true)
    return { status: 'error', error: message, sessionId: input.sessionId }
  }
  if (!requestId) {
    await safeStream(deps, frame, streamId, '⚠️ Orca 未返回 requestId，无法跟踪本轮回复。', true)
    return { status: 'error', error: 'missing requestId', sessionId: input.sessionId }
  }

  let settled: WaitResult | undefined
  let waitError: string | undefined
  const deadline = Date.now() + config.turnTimeoutSec * 1000
  const waiter = (async () => {
    while (!settled && !waitError && Date.now() < deadline) {
      const remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1000))
      try {
        const result = await orca.wait(requestId, remaining)
        // A single wait call caps at 600s: keep waiting until the turn really ends.
        if (result.status !== 'timed_out') settled = result
      } catch (err) {
        waitError = (err as Error).message
      }
    }
  })()

  let lastText = ''
  while (!settled && !waitError && Date.now() < deadline) {
    await sleep(config.pollIntervalMs)
    const text = await currentAnswer(orca, input.sessionId, prompt)
    if (text && text !== lastText) {
      lastText = text
      await safeStream(deps, frame, streamId, text, false, true)
    }
  }
  await waiter

  // `agent wait` can report done a moment before the transcript shows the answer: read again.
  const finalText = (await settledAnswer(orca, input.sessionId, prompt, sleep)) ?? (lastText || undefined)
  const status = waitError ? 'error' : ((settled?.status ?? 'timeout') as TurnStatus)

  if (status === 'done' && finalText) {
    await safeStream(deps, frame, streamId, finalText, true)
    return { status: 'done', requestId, finalText, sessionId: input.sessionId }
  }

  const tail =
    status === 'done'
      ? '⚠️ 本轮已结束，但没读到回复正文，请在 Orca 里查看。'
      : status === 'timeout'
        ? `⏳ 仍在处理中（requestId=${requestId}），稍后可在 Orca 里查看结果。`
        : status === 'error'
          ? `⚠️ 等待 Orca 回复失败：${waitError}`
          : `⚠️ 本轮未完成（status=${status}${settled?.outcome ? `, outcome=${settled.outcome}` : ''}）。`
  await safeStream(deps, frame, streamId, finalText ? `${finalText}\n\n${tail}` : tail, true)
  if (status !== 'done' && chatId && finalText) {
    await replier.push(chatId, finalText).catch((err: Error) => log(`push fallback failed: ${err.message}`))
  }
  return { status, requestId, finalText, error: waitError, sessionId: input.sessionId }
}

/**
 * The first turn of a chat we just created has no requestId to wait on, so the transcript is
 * polled until Orca reports the turn done.
 */
export async function followTurn(
  deps: TurnDeps,
  input: { frame: WeComFrame; sessionId: string; streamId: string },
): Promise<TurnOutcome> {
  const { config, orca } = deps
  const sleep = deps.sleep ?? defaultSleep
  const deadline = Date.now() + config.turnTimeoutSec * 1000
  let lastText = ''
  while (Date.now() < deadline) {
    await sleep(config.pollIntervalMs)
    let read
    try {
      read = await orca.read(input.sessionId)
    } catch {
      continue
    }
    const text = lastAssistantText(read, 0)
    if (text && text !== lastText) {
      lastText = text
      await safeStream(deps, input.frame, input.streamId, text, false, true)
    }
    if (read.state === 'done' && text) {
      await safeStream(deps, input.frame, input.streamId, text, true)
      return { status: 'done', finalText: text, sessionId: input.sessionId }
    }
  }
  const note = lastText ? `${lastText}\n\n⏳ 仍在处理中，稍后可在 Orca 里查看结果。` : '⏳ 仍在处理中，稍后可在 Orca 里查看结果。'
  await safeStream(deps, input.frame, input.streamId, note, true)
  return { status: 'timeout', finalText: lastText, sessionId: input.sessionId }
}

async function currentAnswer(orca: Orca, sessionId: string, prompt: string): Promise<string | undefined> {
  try {
    const read = await orca.read(sessionId)
    return lastAssistantText(read, answerStart(read, prompt))
  } catch {
    return undefined
  }
}

async function settledAnswer(
  orca: Orca,
  sessionId: string,
  prompt: string,
  sleep: (ms: number) => Promise<void>,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const text = await currentAnswer(orca, sessionId, prompt)
    if (text) return text
    await sleep(500)
  }
  return undefined
}

const STALE_SESSION = /No agent .* on this Orca|not found|no longer/i

function isStaleSession(message: string): boolean {
  return STALE_SESSION.test(message)
}

/** A failed passive reply must not kill the turn. */
async function safeStream(
  deps: TurnDeps,
  frame: WeComFrame,
  streamId: string,
  content: string,
  finish: boolean,
  nonBlocking = false,
): Promise<void> {
  try {
    if (nonBlocking) await deps.replier.streamNonBlocking(frame, streamId, content, finish)
    else await deps.replier.stream(frame, streamId, content, finish)
  } catch (err) {
    deps.log(`stream reply failed: ${(err as Error).message}`)
  }
}
