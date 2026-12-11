import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerStart, lastAssistantText, type AgentRead } from '../src/orca.ts'

const read = (entries: AgentRead['entries']): AgentRead => ({ orcaSessionId: 's', kind: 'chat', entries })

test('lastAssistantText only looks at the current turn', () => {
  const history = read([
    { kind: 'message', role: 'user', text: 'old' },
    { kind: 'message', role: 'assistant', text: 'old answer' },
    { kind: 'message', role: 'user', text: 'new' },
    { kind: 'message', role: 'assistant', text: 'new answer' },
  ])
  assert.equal(lastAssistantText(history, 0), 'new answer')
  assert.equal(lastAssistantText(history, 2), 'new answer')
  assert.equal(lastAssistantText(history, 4), undefined)
})

test('lastAssistantText skips tool entries', () => {
  const history = read([
    { kind: 'message', role: 'assistant', text: 'partial' },
    { kind: 'tool', text: 'ran something' },
  ])
  assert.equal(lastAssistantText(history, 0), 'partial')
})

test('answerStart looks only after the prompt we sent', () => {
  const history = read([
    { kind: 'message', role: 'user', text: 'older' },
    { kind: 'message', role: 'assistant', text: 'older answer' },
    { kind: 'message', role: 'user', text: 'our prompt' },
    { kind: 'message', role: 'assistant', text: 'our answer' },
  ])
  assert.equal(answerStart(history, 'our prompt'), 3)
  // The prompt has not landed yet: nothing in the transcript belongs to this turn.
  assert.equal(answerStart(history, 'missing prompt'), 4)
  assert.equal(lastAssistantText(history, answerStart(history, 'missing prompt')), undefined)
})
