import { existsSync, readFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

const STATE_DIR = process.env.ORCA_WECOM_STATE_DIR ?? join(homedir(), '.orca-wecom-connector')

/** The bridge publishes its port and token in control.json; env and the token file are fallbacks. */
function control(): { port: number; token: string } {
  const file = join(STATE_DIR, 'control.json')
  if (existsSync(file)) {
    const published = JSON.parse(readFileSync(file, 'utf8')) as { port?: number; token?: string }
    if (published.port && published.token) return { port: published.port, token: published.token }
  }
  return {
    port: Number(process.env.ORCA_WECOM_CONTROL_PORT ?? 8787),
    token: process.env.ORCA_WECOM_CONTROL_TOKEN ?? readFileSync(join(STATE_DIR, 'control-token'), 'utf8').trim(),
  }
}

async function call(path: string, init?: { method?: string; body?: unknown }): Promise<unknown> {
  const { port, token } = control()
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: init?.method ?? 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: init?.body ? JSON.stringify(init.body) : undefined,
  })
  const json = (await res.json()) as { ok?: boolean; error?: string } & Record<string, unknown>
  if (!res.ok || json.ok === false) throw new Error(json.error ?? `bridge returned ${res.status}`)
  return json
}

const tools = [
  {
    name: 'wecom_send',
    description:
      'Send a Markdown message to a WeCom conversation through the connector bridge. chatId is a group chatid or a userid; use wecom_sessions to list the ones that talked to the bot.',
    inputSchema: {
      type: 'object',
      properties: { chatId: { type: 'string' }, markdown: { type: 'string' } },
      required: ['chatId', 'markdown'],
    },
  },
  {
    name: 'wecom_send_image',
    description: 'Send a local image file (JPG/PNG) to a WeCom conversation.',
    inputSchema: {
      type: 'object',
      properties: { chatId: { type: 'string' }, path: { type: 'string', description: 'absolute local path' } },
      required: ['chatId', 'path'],
    },
  },
  {
    name: 'wecom_send_file',
    description: 'Send a local file to a WeCom conversation.',
    inputSchema: {
      type: 'object',
      properties: { chatId: { type: 'string' }, path: { type: 'string', description: 'absolute local path' } },
      required: ['chatId', 'path'],
    },
  },
  {
    name: 'wecom_sessions',
    description: 'List the WeCom conversations the bridge has seen and the Orca session each is bound to.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'wecom_status',
    description: 'Report whether the connector bridge holds an authenticated WeCom long connection.',
    inputSchema: { type: 'object', properties: {} },
  },
]

const server = new Server({ name: 'orca-wecom-connector', version: '0.1.0' }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const args = (request.params.arguments ?? {}) as Record<string, string>
  try {
    let result: unknown
    switch (request.params.name) {
      case 'wecom_send':
        result = await call('/send', { method: 'POST', body: { chatId: args.chatId, markdown: args.markdown } })
        break
      case 'wecom_send_image':
        result = await call('/send-image', { method: 'POST', body: { chatId: args.chatId, path: args.path } })
        break
      case 'wecom_send_file':
        result = await call('/send-file', { method: 'POST', body: { chatId: args.chatId, path: args.path } })
        break
      case 'wecom_sessions': {
        const [routes, sessions] = await Promise.all([call('/routes'), call('/sessions')])
        result = { ...(routes as object), ...(sessions as object) }
        break
      }
      case 'wecom_status':
        result = await call('/status')
        break
      default:
        throw new Error(`unknown tool ${request.params.name}`)
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] }
  } catch (err) {
    return { content: [{ type: 'text' as const, text: `error: ${(err as Error).message}` }], isError: true }
  }
})

await server.connect(new StdioServerTransport())
