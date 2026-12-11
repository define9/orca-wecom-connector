import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildPrompt, normalizeText, truncate } from '../src/prompt.ts'

test('normalizeText strips a leading mention', () => {
  assert.equal(normalizeText('@机器人  你好\r\n世界'), '你好\n世界')
})

test('truncate keeps the cap and says so', () => {
  assert.equal(truncate('abc', 10), 'abc')
  assert.match(truncate('abcdef', 3), /^abc\n…（已截断，原文 6 字符）$/)
})

test('by default the bot receives the message as it was sent', () => {
  const prompt = buildPrompt({ fromUserId: 'alice', chatType: 'group', chatId: 'g1', text: '@机器人 nihao' }, 100)
  assert.equal(prompt, 'nihao')
})

test('a template wraps the message and fills {text}, {chat} and {user}', () => {
  const prompt = buildPrompt(
    { fromUserId: 'alice', chatType: 'group', chatId: 'g1', text: 'nihao' },
    100,
    '来自 {chat} 的 {user}：{text}\n请直接回答。',
  )
  assert.equal(prompt, '来自 群聊 g1 的 alice：nihao\n请直接回答。')
})
