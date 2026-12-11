import type { Config } from './config.ts'

export interface Conversation {
  key: string
  chatType: 'single' | 'group'
  chatId?: string
  userId: string
}

export function conversationOf(msg: { from: { userid: string }; chattype: 'single' | 'group'; chatid?: string }): Conversation {
  const userId = msg.from?.userid ?? ''
  return msg.chattype === 'group'
    ? { key: `group:${msg.chatid ?? ''}`, chatType: 'group', chatId: msg.chatid, userId }
    : { key: `single:${userId}`, chatType: 'single', userId }
}

export type AuthDecision = { ok: true } | { ok: false; reason: string }

/** Fail closed: an unlisted user or group never reaches an Orca agent. */
export function authorize(config: Config, conversation: Conversation): AuthDecision {
  if (!conversation.userId) return { ok: false, reason: 'missing userid' }
  if (!config.allowUserIds.includes(conversation.userId)) {
    return { ok: false, reason: `userid ${conversation.userId} not in allowUserIds` }
  }
  if (conversation.chatType === 'group') {
    if (!conversation.chatId) return { ok: false, reason: 'group message without chatid' }
    // allowAnyChat trades per-group config for "any group, but only my allow-listed userids".
    if (!config.allowAnyChat && !config.allowChatIds.includes(conversation.chatId)) {
      return { ok: false, reason: `chatid ${conversation.chatId} not in allowChatIds` }
    }
  }
  return { ok: true }
}

export class Dedupe {
  private readonly seen = new Map<string, number>()
  private readonly ttlMs: number

  constructor(ttlMs = 10 * 60 * 1000) {
    this.ttlMs = ttlMs
  }

  /** Returns true the first time an id is seen within the TTL. */
  accept(id: string, now = Date.now()): boolean {
    for (const [key, at] of this.seen) {
      if (now - at > this.ttlMs) this.seen.delete(key)
    }
    if (this.seen.has(id)) return false
    this.seen.set(id, now)
    return true
  }
}

/** One turn at a time per conversation; extra messages wait, then get dropped when the queue is long. */
export class Serializer {
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly depth = new Map<string, number>()
  private readonly maxQueued: number

  constructor(maxQueued = 3) {
    this.maxQueued = maxQueued
  }

  run<T>(key: string, task: () => Promise<T>): Promise<T> | undefined {
    const queued = this.depth.get(key) ?? 0
    if (queued >= this.maxQueued) return undefined
    this.depth.set(key, queued + 1)
    const tail = (this.tails.get(key) ?? Promise.resolve()).then(task)
    this.tails.set(
      key,
      tail.catch(() => undefined).finally(() => {
        this.depth.set(key, (this.depth.get(key) ?? 1) - 1)
      }),
    )
    return tail
  }
}
