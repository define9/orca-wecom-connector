import assert from 'node:assert/strict'
import { test } from 'node:test'
import { handleTurn, runTurn, type TurnInput } from '../src/bridge/turn.ts'
import { Orca, type AgentRead, type BotChat, type SendReceipt, type WaitResult } from '../src/orca.ts'
import { RouteStore } from '../src/routes.ts'
import type { Replier, WeComFrame } from '../src/wecom.ts'
import { testConfig } from './helpers.ts'

const frame: WeComFrame = { headers: { req_id: 'req-1' }, body: { msgid: 'm1' } }

const input: TurnInput = {
  frame,
  conversationKey: 'single:alice',
  fromUserId: 'alice',
  chatType: 'single',
  text: 'hello',
}

class FakeReplier implements Replier {
  readonly calls: Array<{ content: string; finish: boolean; nonBlocking: boolean }> = []
  readonly pushes: Array<{ chatId: string; markdown: string }> = []
  failStreams = false

  async stream(_f: unknown, _id: string, content: string, finish: boolean): Promise<unknown> {
    if (this.failStreams) throw new Error('passive window expired')
    this.calls.push({ content, finish, nonBlocking: false })
    return {}
  }
  async streamNonBlocking(_f: unknown, _id: string, content: string, finish: boolean): Promise<unknown> {
    this.calls.push({ content, finish, nonBlocking: true })
    return {}
  }
  async push(chatId: string, markdown: string): Promise<unknown> {
    this.pushes.push({ chatId, markdown })
    return {}
  }
}

interface FakeScript {
  /** Assistant texts returned by successive reads, once a message has been sent. */
  answers?: string[]
  /** Transcript before anything is sent (used by the agent-launch path). */
  initial?: AgentRead
  waits?: WaitResult[]
  sendError?: Error
  waitError?: Error
  botChats?: BotChat[][]
  askBotNewChat?: (botName: string, subject: string, body: string, fromHandle: string) => void
  askErrorOnce?: Error
  terminalHandle?: string
  launch?: { sessionId: string }
}

function fakeOrca(script: FakeScript) {
  const sent: string[] = []
  const asked: Array<{ botName: string; subject: string; body: string; fromHandle: string }> = []
  let readIndex = 0
  let chatsIndex = 0
  let askCount = 0
  let waitIndex = 0

  const orca = Object.create(Orca.prototype) as Orca
  Object.assign(orca, {
    sent,
    asked,
    read: async (): Promise<AgentRead> => {
      if (sent.length === 0) return script.initial ?? { orcaSessionId: 's', kind: 'chat', entries: [], state: 'done' }
      const answers = script.answers ?? []
      const answer = answers[Math.min(readIndex++, answers.length - 1)]
      const entries: AgentRead['entries'] = [{ kind: 'message', role: 'user', text: sent[sent.length - 1] }]
      if (answer) entries.push({ kind: 'message', role: 'assistant', text: answer })
      return { orcaSessionId: 's', kind: 'chat', entries, state: 'done' }
    },
    send: async (_sessionId: string, text: string): Promise<SendReceipt> => {
      if (script.sendError) throw script.sendError
      sent.push(text)
      return { status: 'accepted', receipt: { requestId: 'r-1' } }
    },
    wait: async (): Promise<WaitResult> => {
      if (script.waitError) throw script.waitError
      const waits = script.waits ?? [{ requestId: 'r-1', status: 'done', outcome: 'success' }]
      return waits[Math.min(waitIndex++, waits.length - 1)]
    },
    botChats: async () => script.botChats?.[Math.min(chatsIndex++, (script.botChats?.length ?? 1) - 1)] ?? [],
    askBotNewChat: async (botName: string, subject: string, body: string, fromHandle: string) => {
      askCount += 1
      if (script.askErrorOnce && askCount === 1) throw script.askErrorOnce
      asked.push({ botName, subject, body, fromHandle })
      script.askBotNewChat?.(botName, subject, body, fromHandle)
    },
    createTerminal: async () => ({ terminal: { handle: script.terminalHandle ?? 'term_new' } }),
    launchChat: async () => ({ outcome: script.launch ?? { kind: 'structured' } }),
  })
  return orca as Orca & { sent: string[]; asked: typeof asked }
}

test('a finished turn streams the answer and closes the stream', async () => {
  const replier = new FakeReplier()
  const orca = fakeOrca({ answers: ['partial', 'final answer'] })
  const outcome = await runTurn(
    { config: testConfig(), orca, replier, log: () => {}, sleep: async () => {} },
    { ...input, sessionId: 's' },
  )
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.requestId, 'r-1')
  assert.equal(outcome.finalText, 'final answer')
  assert.match(replier.calls[0].content, /正在处理/)
  assert.equal(replier.calls[0].finish, false)
  const last = replier.calls.at(-1)!
  assert.equal(last.finish, true)
  assert.equal(last.content, 'final answer')
})

test('text from earlier turns is never taken as this turn\'s answer', async () => {
  const replier = new FakeReplier()
  // The bootstrap answer of a freshly created chat is in the transcript, but our prompt is not yet.
  const orca = fakeOrca({ initial: { orcaSessionId: 's', kind: 'chat', entries: [{ kind: 'message', role: 'assistant', text: 'READY' }], state: 'done' } })
  const outcome = await runTurn(
    { config: testConfig({ turnTimeoutSec: 1 }), orca, replier, log: () => {}, sleep: async () => {} },
    { ...input, sessionId: 's' },
  )
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.finalText, undefined)
  assert.ok(!replier.calls.some((call) => call.content.includes('READY')), 'the bootstrap answer must not leak')
  assert.match(replier.calls.at(-1)!.content, /没读到回复正文/)
})

test('a wait that times out at the 600s cap keeps waiting', async () => {
  const replier = new FakeReplier()
  const orca = fakeOrca({
    answers: ['late answer'],
    waits: [
      { requestId: 'r-1', status: 'timed_out' },
      { requestId: 'r-1', status: 'done', outcome: 'success' },
    ],
  })
  const outcome = await runTurn(
    { config: testConfig(), orca, replier, log: () => {}, sleep: async () => {} },
    { ...input, sessionId: 's' },
  )
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.finalText, 'late answer')
})

test('a refused send closes the stream with the reason', async () => {
  const replier = new FakeReplier()
  const orca = fakeOrca({ sendError: new Error('chat agent is a terminal') })
  const outcome = await runTurn(
    { config: testConfig(), orca, replier, log: () => {}, sleep: async () => {} },
    { ...input, sessionId: 's' },
  )
  assert.equal(outcome.status, 'error')
  assert.match(replier.calls.at(-1)!.content, /无法转交给 Orca/)
  assert.equal(replier.calls.at(-1)!.finish, true)
})

test('a non-success wait still closes the stream and explains why', async () => {
  const replier = new FakeReplier()
  const orca = fakeOrca({ answers: ['half'], waits: [{ requestId: 'r-1', status: 'refused' }] })
  const outcome = await runTurn(
    { config: testConfig(), orca, replier, log: () => {}, sleep: async () => {} },
    { ...input, chatType: 'group', chatId: 'g1', conversationKey: 'group:g1', sessionId: 's' },
  )
  assert.equal(outcome.status, 'refused')
  assert.match(replier.calls.at(-1)!.content, /status=refused/)
  assert.equal(replier.pushes.length, 1)
  assert.equal(replier.pushes[0].chatId, 'g1')
})

test('a broken passive window does not crash the turn', async () => {
  const replier = new FakeReplier()
  replier.failStreams = true
  const orca = fakeOrca({ answers: ['answer'] })
  const outcome = await runTurn(
    { config: testConfig(), orca, replier, log: () => {}, sleep: async () => {} },
    { ...input, sessionId: 's' },
  )
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.finalText, 'answer')
})

test('handleTurn refuses a conversation with no route when autoBind is off', async () => {
  const replier = new FakeReplier()
  const config = testConfig()
  const orca = fakeOrca({})
  const outcome = await handleTurn(
    { config, orca, replier, log: () => {}, sleep: async () => {}, routes: new RouteStore(config.stateDir) },
    input,
  )
  assert.equal(outcome.status, 'error')
  assert.equal(outcome.error, 'unrouted')
  assert.equal(replier.calls.at(-1)!.finish, true)
  assert.match(replier.calls.at(-1)!.content, /尚未绑定/)
})

test('handleTurn reuses the routed session without creating anything', async () => {
  const replier = new FakeReplier()
  const config = testConfig({ autoBind: 'bot', botName: 'bot-1' })
  const routes = new RouteStore(config.stateDir, { 'single:alice': 's' })
  const orca = fakeOrca({ answers: ['answer'] })
  const outcome = await handleTurn({ config, orca, replier, log: () => {}, sleep: async () => {}, routes }, input)
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.sessionId, 's')
  assert.equal(outcome.created, undefined)
  assert.equal(orca.asked.length, 0)
})

test('a new group gets its own bot chat, which is then remembered', async () => {
  const replier = new FakeReplier()
  const config = testConfig({ autoBind: 'bot', botName: 'bot-1', callerHandle: 'term_1' })
  const routes = new RouteStore(config.stateDir)
  const orca = fakeOrca({
    answers: ['bot answer'],
    botChats: [
      [{ id: 'home', home: true, lastActivityAt: 1 }],
      [
        { id: 'home', home: true, lastActivityAt: 1 },
        { id: 'new-chat', title: '企微-群g1', lastActivityAt: 2 },
      ],
    ],
  })
  const outcome = await handleTurn(
    { config, orca, replier, log: () => {}, sleep: async () => {}, routes },
    { ...input, conversationKey: 'group:g1', chatType: 'group', chatId: 'g1' },
  )
  assert.equal(orca.asked.length, 1)
  assert.equal(orca.asked[0].botName, 'bot-1')
  assert.equal(orca.asked[0].fromHandle, 'term_1')
  assert.match(orca.asked[0].subject, /^企微-群g1$/)
  assert.match(orca.asked[0].body, /READY/, 'the chat is opened with a throwaway bootstrap question')
  // The real message goes through agent send, whose answer is in the transcript.
  assert.equal(orca.sent[0], 'hello', 'the bot receives the message as it was sent')
  assert.equal(outcome.created, true)
  assert.equal(outcome.sessionId, 'new-chat')
  assert.equal(outcome.finalText, 'bot answer')
  assert.equal(routes.get('group:g1'), 'new-chat')
  assert.equal(replier.calls.at(-1)!.finish, true)
  assert.equal(replier.calls.filter((call) => /正在处理/.test(call.content)).length, 1, 'only one placeholder is sent')
})

test('a route whose chat no longer exists is dropped and rebuilt', async () => {
  const replier = new FakeReplier()
  const config = testConfig({ autoBind: 'bot', botName: 'bot-1', callerHandle: 'term_1' })
  const routes = new RouteStore(config.stateDir, { 'single:alice': 'gone' })
  let sends = 0
  const orca = fakeOrca({ answers: ['fresh answer'], botChats: [[{ id: 'home' }], [{ id: 'home' }, { id: 'new-chat', lastActivityAt: 2 }]] })
  const originalSend = orca.send.bind(orca)
  Object.assign(orca, {
    send: async (sessionId: string, text: string) => {
      sends += 1
      if (sessionId === 'gone') throw new Error('No agent gone on this Orca. If it runs on another host, run this there or add --environment <host>.')
      return originalSend(sessionId, text)
    },
  })
  const outcome = await handleTurn({ config, orca, replier, log: () => {}, sleep: async () => {}, routes }, input)
  assert.equal(sends, 2, 'the stale chat is tried once, then the conversation is rebound')
  assert.equal(outcome.sessionId, 'new-chat')
  assert.equal(outcome.finalText, 'fresh answer')
  assert.equal(routes.get('single:alice'), 'new-chat')
  // The person sees one message: no internal error, and only one stream was opened.
  assert.ok(!replier.calls.some((call) => call.content.includes('无法转交给 Orca')), 'the stale route must stay invisible')
  assert.equal(replier.calls.filter((call) => /正在处理/.test(call.content)).length, 1)
  assert.equal(replier.calls.filter((call) => call.finish).length, 1)
})

test('a stale caller handle is replaced and the chat is still created', async () => {
  const replier = new FakeReplier()
  const config = testConfig({ autoBind: 'bot', botName: 'bot-1' })
  const routes = new RouteStore(config.stateDir)
  const orca = fakeOrca({
    answers: ['answer'],
    botChats: [[{ id: 'home' }], [{ id: 'home' }, { id: 'new-chat', lastActivityAt: 2 }]],
    askErrorOnce: new Error('Could not determine the calling terminal for this orchestration command'),
    terminalHandle: 'term_fresh',
  })
  const outcome = await handleTurn({ config, orca, replier, log: () => {}, sleep: async () => {}, routes }, input)
  assert.equal(outcome.sessionId, 'new-chat')
  assert.equal(routes.get('single:alice'), 'new-chat')
})

test('a new conversation can also open a plain chat agent', async () => {
  const replier = new FakeReplier()
  const config = testConfig({ autoBind: 'agent', worktree: 'path:/repo' })
  const routes = new RouteStore(config.stateDir)
  const orca = fakeOrca({
    initial: { orcaSessionId: 'launched', kind: 'chat', entries: [{ kind: 'message', role: 'assistant', text: 'agent answer' }], state: 'done' },
    launch: { sessionId: 'launched' },
  })
  const outcome = await handleTurn({ config, orca, replier, log: () => {}, sleep: async () => {}, routes }, input)
  assert.equal(outcome.sessionId, 'launched')
  assert.equal(outcome.finalText, 'agent answer')
  assert.equal(routes.get('single:alice'), 'launched')
})

test('autoBind default sends every new conversation to one session', async () => {
  const replier = new FakeReplier()
  const config = testConfig({ autoBind: 'default', defaultSessionId: 'shared' })
  const orca = fakeOrca({ answers: ['answer'] })
  const outcome = await handleTurn(
    { config, orca, replier, log: () => {}, sleep: async () => {}, routes: new RouteStore(config.stateDir) },
    input,
  )
  assert.equal(outcome.sessionId, 'shared')
  assert.equal(outcome.status, 'done')
})

test('a bot that never opens a chat reports the failure instead of hanging', async () => {
  const replier = new FakeReplier()
  const config = testConfig({ autoBind: 'bot', botName: 'bot-1', callerHandle: 'term_1' })
  const orca = fakeOrca({ botChats: [[{ id: 'home', home: true }]] })
  const outcome = await handleTurn(
    { config, orca, replier, log: () => {}, sleep: async () => {}, routes: new RouteStore(config.stateDir) },
    input,
  )
  assert.equal(outcome.status, 'error')
  assert.match(outcome.error ?? '', /did not open a new chat/)
  assert.match(replier.calls.at(-1)!.content, /无法为该会话创建 Orca 会话/)
})
