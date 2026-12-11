import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authorize, conversationOf, Dedupe, Serializer } from '../src/guard.ts'
import { testConfig } from './helpers.ts'

test('conversation keys distinguish group and single chat', () => {
  assert.equal(conversationOf({ from: { userid: 'alice' }, chattype: 'group', chatid: 'group-1' }).key, 'group:group-1')
  assert.equal(conversationOf({ from: { userid: 'alice' }, chattype: 'single' }).key, 'single:alice')
})

test('authorization fails closed', () => {
  const config = testConfig()
  assert.equal(authorize(config, conversationOf({ from: { userid: 'alice' }, chattype: 'single' })).ok, true)
  assert.equal(authorize(config, conversationOf({ from: { userid: 'mallory' }, chattype: 'single' })).ok, false)
  assert.equal(authorize(config, conversationOf({ from: { userid: 'alice' }, chattype: 'group', chatid: 'other' })).ok, false)
  assert.equal(authorize(config, conversationOf({ from: { userid: 'alice' }, chattype: 'group' })).ok, false)
  assert.equal(
    authorize(testConfig({ allowUserIds: [] }), conversationOf({ from: { userid: 'alice' }, chattype: 'single' })).ok,
    false,
  )
})

test('allowAnyChat accepts any group but still checks the sender', () => {
  const config = testConfig({ allowAnyChat: true, allowChatIds: [] })
  assert.equal(
    authorize(config, conversationOf({ from: { userid: 'alice' }, chattype: 'group', chatid: 'brand-new' })).ok,
    true,
  )
  assert.equal(
    authorize(config, conversationOf({ from: { userid: 'mallory' }, chattype: 'group', chatid: 'brand-new' })).ok,
    false,
  )
})

test('dedupe drops a replayed msgid', () => {
  const dedupe = new Dedupe(1000)
  assert.equal(dedupe.accept('m1', 0), true)
  assert.equal(dedupe.accept('m1', 500), false)
  assert.equal(dedupe.accept('m1', 2000), true)
})

test('serializer runs one turn at a time per conversation and drops when full', async () => {
  const serializer = new Serializer(2)
  const order: string[] = []
  const first = serializer.run('k', async () => {
    order.push('start-1')
    await new Promise((r) => setTimeout(r, 20))
    order.push('end-1')
  })
  const second = serializer.run('k', async () => {
    order.push('start-2')
  })
  assert.ok(first)
  assert.ok(second)
  assert.equal(serializer.run('k', async () => {}), undefined)
  await Promise.all([first, second])
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2'])
})
