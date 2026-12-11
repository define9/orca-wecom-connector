import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { Config } from '../src/config.ts'
import { startControlApi } from '../src/bridge/control-api.ts'
import { RouteStore } from '../src/routes.ts'
import type { WeComBridge } from '../src/wecom.ts'
import { testConfig } from './helpers.ts'

const stateDir = mkdtempSync(join(tmpdir(), 'orca-wecom-control-'))
const port = 18000 + Math.floor(Math.random() * 2000)
const token = 'test-token'
writeFileSync(join(stateDir, 'control-token'), token, { mode: 0o600 })

const pushes: Array<{ chatId: string; markdown: string }> = []
const bridge = {
  isAuthenticated: true,
  client: { isConnected: true },
  push: async (chatId: string, markdown: string) => {
    pushes.push({ chatId, markdown })
    return {}
  },
  sendImage: async () => ({}),
  sendFile: async () => ({}),
} as unknown as WeComBridge

const config: Config = testConfig({ stateDir, controlPort: port, pollIntervalMs: 1000 })
const routes = new RouteStore(stateDir, { 'single:alice': 'session-1' })

let server: ReturnType<typeof startControlApi>
let client: Client

before(async () => {
  server = startControlApi({
    config,
    bridge,
    token,
    routes,
    conversations: () => [{ key: 'single:alice', userId: 'alice', sessionId: 'session-1' }],
    log: () => {},
  })
  await new Promise((resolve) => server!.once('listening', resolve))
  client = new Client({ name: 'selftest', version: '0.1.0' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--experimental-strip-types', 'src/mcp/main.ts'],
      env: { ...process.env, ORCA_WECOM_STATE_DIR: stateDir, ORCA_WECOM_CONTROL_PORT: String(port) },
    }),
  )
})

after(async () => {
  await client?.close()
  server?.close()
})

test('the control API rejects requests without the token', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/status`)
  assert.equal(res.status, 401)
})

test('the MCP server lists the WeCom tools', async () => {
  const { tools } = await client.listTools()
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['wecom_send', 'wecom_send_file', 'wecom_send_image', 'wecom_sessions', 'wecom_status'],
  )
})

test('wecom_status reports the bridge connection', async () => {
  const result = await client.callTool({ name: 'wecom_status', arguments: {} })
  const text = (result.content as Array<{ text: string }>)[0].text
  assert.match(text, /"authenticated": true/)
})

test('wecom_send goes through the one long connection', async () => {
  await client.callTool({ name: 'wecom_send', arguments: { chatId: 'group-1', markdown: '**hi**' } })
  assert.deepEqual(pushes, [{ chatId: 'group-1', markdown: '**hi**' }])
})

test('wecom_sessions lists bound conversations', async () => {
  const result = await client.callTool({ name: 'wecom_sessions', arguments: {} })
  assert.match((result.content as Array<{ text: string }>)[0].text, /session-1/)
})

test('a tool error comes back as an error result, not a crash', async () => {
  const result = await client.callTool({ name: 'wecom_send', arguments: { chatId: 'group-1' } })
  assert.equal(result.isError, true)
})
