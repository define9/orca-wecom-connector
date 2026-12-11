import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../src/config.ts'

function writeYaml(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wecom-'))
  const path = join(dir, 'config.yaml')
  writeFileSync(path, body)
  return path
}

test('a yaml config is read with secure defaults', () => {
  const config = loadConfig(writeYaml('security:\n  allowUserIds: [alice]\n'))
  assert.deepEqual(config.allowUserIds, ['alice'])
  assert.deepEqual(config.allowChatIds, [])
  assert.equal(config.allowAnyChat, false)
  assert.equal(config.autoBind, 'off')
  assert.equal(config.replyUnauthorized, false)
  assert.equal(config.controlPort, 8787)
})

test('autoBind bot needs a bot name', () => {
  assert.throws(() => loadConfig(writeYaml('sessions:\n  autoBind: bot\n')), /sessions.bot is required/)
  const config = loadConfig(writeYaml('sessions:\n  autoBind: bot\n  bot: 值班专员\n'))
  assert.equal(config.autoBind, 'bot')
  assert.equal(config.botName, '值班专员')
})

test('autoBind agent needs a worktree and an unknown mode is refused', () => {
  assert.throws(() => loadConfig(writeYaml('sessions:\n  autoBind: agent\n')), /sessions.worktree is required/)
  assert.throws(() => loadConfig(writeYaml('sessions:\n  autoBind: magic\n')), /autoBind must be one of/)
})

test('a malformed allowlist is refused rather than silently empty', () => {
  assert.throws(() => loadConfig(writeYaml('security:\n  allowUserIds: alice\n')), /must be a list of strings/)
})
