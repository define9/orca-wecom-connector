/**
 * End-to-end self-test of the connector's core without WeCom credentials:
 * a fake WeCom frame + a fake replier, but a REAL Orca chat agent turn.
 *
 *   node --experimental-strip-types scripts/selftest.ts <orcaSessionId> ["text to send"]
 */
import { loadConfig } from '../src/config.ts'
import { Orca } from '../src/orca.ts'
import { handleTurn } from '../src/bridge/turn.ts'
import { RouteStore } from '../src/routes.ts'
import type { Replier, WeComFrame } from '../src/wecom.ts'

const sessionId = process.argv[2] ?? process.env.ORCA_SELFTEST_SESSION
const text = process.argv[3] ?? '自测：请只回复 SELFTEST-OK，不要做任何其他操作。'
if (!sessionId) {
  console.error('usage: selftest.ts <orcaSessionId> [text]')
  process.exit(2)
}

const started = Date.now()
const at = () => `${String(Date.now() - started).padStart(6)}ms`

const replier: Replier = {
  async stream(_frame, _id, content, finish) {
    console.log(`${at()} stream${finish ? ' [finish]' : ''}: ${content.slice(0, 200)}`)
    return {}
  },
  async streamNonBlocking(_frame, _id, content) {
    console.log(`${at()} stream (update): ${content.slice(0, 200)}`)
    return {}
  },
  async push(chatId, markdown) {
    console.log(`${at()} push -> ${chatId}: ${markdown.slice(0, 200)}`)
    return {}
  },
}

const frame: WeComFrame = {
  headers: { req_id: 'selftest-req' },
  body: { msgid: 'selftest-msg', msgtype: 'text' },
}

const config = { ...loadConfig(), turnTimeoutSec: 240, pollIntervalMs: 2000 }
const orca = new Orca(config.orcaBin)
const routes = new RouteStore(config.stateDir, { 'single:selftest': sessionId })

console.log(`orca ${await orca.version()} · session ${sessionId}`)
const outcome = await handleTurn(
  { config, orca, replier, log: (m) => console.log(`${at()} log: ${m}`), routes },
  { frame, conversationKey: 'single:selftest', fromUserId: 'selftest', chatType: 'single', text },
)
console.log(`${at()} outcome: ${JSON.stringify(outcome)}`)
process.exit(outcome.status === 'done' && outcome.finalText ? 0 : 1)
