import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RouteStore } from '../src/routes.ts'

test('routes persist and a second store sees them without a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wecom-'))
  const first = new RouteStore(dir, { 'group:a': 'session-a' })
  assert.equal(first.get('group:a'), 'session-a')
  first.set('group:b', 'session-b', 'auto', '企微-群b')
  const second = new RouteStore(dir, { 'group:a': 'session-a' })
  assert.equal(second.get('group:b'), 'session-b')
  assert.equal(second.list().find((r) => r.key === 'group:b')?.source, 'auto')
  assert.equal(second.remove('group:b'), true)
  assert.equal(new RouteStore(dir).get('group:b'), undefined)
})

test('a route added by another process is picked up on the next read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wecom-'))
  const store = new RouteStore(dir)
  assert.equal(store.get('single:alice'), undefined)
  writeFileSync(
    join(dir, 'routes.json'),
    JSON.stringify({ version: 1, routes: { 'single:alice': { sessionId: 's1', source: 'manual', createdAt: 'now' } } }),
  )
  assert.equal(store.get('single:alice'), 's1')
})

test('a malformed routes file keeps the last good table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wecom-'))
  const store = new RouteStore(dir)
  store.set('group:a', 'session-a', 'auto')
  writeFileSync(join(dir, 'routes.json'), '{ not json')
  assert.equal(store.get('group:a'), 'session-a')
})
