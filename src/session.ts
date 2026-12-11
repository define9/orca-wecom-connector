import type { CallerHandle } from './caller.ts'
import type { Orca } from './orca.ts'

export interface CreatedSession {
  sessionId: string
  label: string
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const BOOTSTRAP = '新会话初始化：请只回复 READY，不要执行任何其他操作，也不要调用任何工具。'

/**
 * A new WeCom conversation gets its own chat of the configured bot, so the bot's SOUL, memory
 * and tools apply and each group keeps its own thread.
 *
 * Creating a bot chat is only possible by asking the bot something, and the answer to that
 * question comes back as mail to the caller rather than into the chat. So the chat is opened
 * with a throwaway bootstrap question, and the real message is then sent with `agent send`,
 * whose answer does land in the transcript.
 */
export async function createBotChat(
  orca: Orca,
  botName: string,
  subject: string,
  caller: CallerHandle,
  log: (message: string) => void,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<CreatedSession> {
  const before = new Set((await orca.botChats(botName)).map((chat) => chat.id))
  let handle = await caller.get()
  try {
    await orca.askBotNewChat(botName, subject, BOOTSTRAP, handle)
  } catch (err) {
    const message = (err as Error).message
    if (!/calling terminal|terminal_handle_stale|not found|closed/i.test(message)) throw err
    log(`caller handle unusable (${message}); creating a new terminal`)
    handle = await caller.refresh()
    await orca.askBotNewChat(botName, subject, BOOTSTRAP, handle)
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const fresh = (await orca.botChats(botName)).filter((chat) => !before.has(chat.id) && !chat.closed)
    if (fresh.length > 0) {
      const newest = fresh.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0]
      return { sessionId: newest.id, label: newest.title ?? subject }
    }
    log(`waiting for the new chat of ${botName} to appear (${attempt + 1}/10)`)
    await sleep(1000)
  }
  throw new Error(`bot "${botName}" did not open a new chat`)
}

/** Alternative for a plain chat agent in a fixed workspace. */
export async function createAgentChat(orca: Orca, agent: string, worktree: string, prompt: string): Promise<CreatedSession> {
  const launched = await orca.launchChat(agent, worktree, prompt)
  const sessionId = launched.outcome?.sessionId
  if (!sessionId) throw new Error(`orca agent launch did not return a chat session (kind=${launched.outcome?.kind ?? 'unknown'})`)
  return { sessionId, label: worktree }
}
