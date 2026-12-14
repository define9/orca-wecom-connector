import {
  Badge,
  Button,
  Callout,
  Card,
  Code,
  EmptyState,
  Heading,
  List,
  ListItem,
  Row,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  atom,
  on,
  plugin,
  read,
  set,
  shell,
  type PanelContext,
} from 'orca'

interface Status {
  status: string
  bot: string | null
  lastError: string | null
  credentials: boolean
}

interface Scope {
  inBotWorkspace: boolean
  focusedWorkspace: string | null
  bot: string | null
  focusedIsBot: boolean
}

interface Route {
  key: string
  sessionId: string
  label?: string
  lastActivityAt?: number | null
}

type Scan = { pending: boolean; pageUrl?: string }

/** Which domain of the panel is open; Orca keeps the choice between reloads. */
const tab = atom('wecom.panel.tab', 'connect', { persist: 'plugin' })
const status = atom<Status | null>(null)
const scope = atom<Scope | null>(null)
const routes = atom<Route[]>([])
const saved = atom<Record<string, unknown>>({})
const draft = atom<Record<string, unknown>>({})
const dirty = atom(false)
const note = atom('')
const toolNote = atom('')
const failure = atom('')
const scan = atom<Scan>({ pending: false })

const text = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const line = (value: unknown): string => (typeof value === 'string' ? value : '')

const pad2 = (value: number): string => String(value).padStart(2, '0')

const when = (value?: number | null): string => {
  if (!value) return ''
  const at = new Date(value)
  return `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ${pad2(at.getHours())}:${pad2(at.getMinutes())}`
}

async function call(name: string, input?: unknown): Promise<unknown> {
  const answer = await plugin.request(name, input as never)
  return answer && typeof answer === 'object' && 'output' in answer ? (answer as { output: unknown }).output : answer
}

async function refresh(): Promise<void> {
  try {
    const [state, where, values, list] = await Promise.all([call('status'), call('scope'), call('settings'), call('routes')])
    set(status, state as Status)
    set(scope, where as Scope)
    const next = (values as { settings?: Record<string, unknown> }).settings ?? {}
    set(saved, next)
    if (!read(dirty)) set(draft, { ...next })
    set(routes, (list as { routes?: Route[] }).routes ?? [])
    set(failure, '')
  } catch (error) {
    set(failure, text(error))
  }
}

async function run(action: () => Promise<void>): Promise<void> {
  try {
    await action()
    set(failure, '')
  } catch (error) {
    set(failure, text(error))
  }
  await refresh()
}

const toggle = (): Promise<void> => run(async () => void (await call('toggle')))
const reconnect = (): Promise<void> => run(async () => void (await call('reconnect')))
const attach = (): Promise<void> =>
  run(async () => {
    const answer = (await call('attach-bot')) as { message?: string }
    set(toolNote, answer.message ?? '')
  })

const bindCurrent = (): Promise<void> =>
  run(async () => {
    const where = read(scope)
    await call('bind-bot', { name: where?.focusedWorkspace ?? null })
  })

/** Opens WeCom's own QR page; it answers `opened: false` when the person declines or cannot be asked. */
async function openPage(page: string | undefined): Promise<void> {
  if (!page) return
  const answer = await shell.openExternal(page)
  if (answer.opened) {
    set(note, '')
    return
  }
  const why = answer.reason === 'cancelled' ? '你取消了打开外部链接' : 'Orca 窗口不可见，无法确认'
  set(note, `没有打开扫码页：${why}。点「打开扫码页」重试。`)
}

const startScan = (): Promise<void> =>
  run(async () => {
    const answer = (await call('qr-start')) as { pageUrl?: string }
    set(scan, { pending: true, pageUrl: answer.pageUrl })
    set(note, '')
    await openPage(answer.pageUrl)
  })

const cancelScan = (): Promise<void> =>
  run(async () => {
    set(scan, { pending: false })
    await call('qr-cancel')
    set(note, '已取消扫码。')
  })

const unbind = (): Promise<void> =>
  run(async () => {
    const answer = (await call('unbind')) as { message?: string }
    set(scan, { pending: false })
    set(note, answer.message ?? '')
  })

const openScanPage = (): Promise<void> =>
  run(() => openPage(read(scan).pageUrl))

const openSession = (sessionId: string): Promise<void> =>
  run(async () => {
    await call('open-session', { sessionId })
    set(note, '已在 Orca 中打开该会话。')
  })

function edit(key: string, value: unknown): void {
  set(draft, { ...read(draft), [key]: value })
  set(dirty, true)
}

async function saveSettings(): Promise<void> {
  const next = read(draft)
  const before = read(saved)
  await run(async () => {
    for (const key of Object.keys(next)) {
      if (JSON.stringify(next[key]) === JSON.stringify(before[key])) continue
      await call('set-setting', { key, value: next[key] })
    }
    set(dirty, false)
    set(note, '设置已保存。')
  })
}

function resetDraft(): void {
  set(draft, { ...read(saved) })
  set(dirty, false)
}

export function setup(ctx: PanelContext): void {
  void refresh()
  ctx.subscriptions.push(plugin.on('status', (payload) => set(status, payload as unknown as Status)))
  ctx.subscriptions.push(plugin.on('scope', (payload) => set(scope, payload as unknown as Scope)))
  ctx.subscriptions.push(plugin.on('routes', (payload) => set(routes, (payload as { routes?: Route[] }).routes ?? [])))
  ctx.subscriptions.push(
    plugin.on('qr', (payload) => {
      set(scan, { pending: false })
      set(note, line((payload as { message?: string }).message))
      void refresh()
    }),
  )
  ctx.subscriptions.push(on('workspace.changed', () => void refresh()))
}

function toneOf(state: string): 'success' | 'danger' | 'warning' | 'neutral' {
  if (/已连接/.test(state)) return 'success'
  if (/冲突/.test(state)) return 'danger'
  if (/暂停|未配置|未绑定/.test(state)) return 'neutral'
  return 'warning'
}

/** The WeCom bot behind the long connection: one at a time, bound by scanning. */
function BotCard() {
  const bound = read(status)?.credentials === true
  const current = read(scan)
  const hint = read(note)
  return (
    <Card title="企微机器人" description={bound ? '已绑定；取消绑定后可以重新扫码绑定。' : '用企业微信扫码即可绑定。'}>
      <Stack gap="sm">
        {current.pending ? <Text muted size="xs">在浏览器打开的企微扫码页里用企业微信扫码并确认，完成后自动绑定并连接。</Text> : null}
        <Row gap="xs" wrap>
          {current.pending ? <Button variant="outline" onPress={openScanPage}>打开扫码页</Button> : null}
          {current.pending ? (
            <Button variant="ghost" onPress={cancelScan}>取消扫码</Button>
          ) : bound ? (
            <Button variant="outline" tone="danger" onPress={unbind}>取消绑定</Button>
          ) : (
            <Button variant="solid" onPress={startScan}>扫码绑定企微机器人</Button>
          )}
        </Row>
        {hint ? <Text muted size="xs">{hint}</Text> : null}
      </Stack>
    </Card>
  )
}

function ConnectTab() {
  const state = read(status)
  const current = state?.status ?? '读取中…'
  const hint = read(toolNote)
  return (
    <Stack gap="md">
      <Card title="连接状态" description={state?.lastError ?? undefined}>
        <Stack gap="sm">
          <Row gap="xs" align="center">
            <Badge tone={toneOf(current)}>{current}</Badge>
          </Row>
          <Row gap="xs" wrap>
            <Button variant="solid" onPress={toggle}>{/已暂停/.test(current) ? '恢复' : '暂停'}</Button>
            <Button variant="outline" onPress={reconnect}>重连</Button>
            <Button variant="outline" onPress={attach}>挂企微工具</Button>
          </Row>
          {hint ? <Text muted size="xs">{hint}</Text> : null}
        </Stack>
      </Card>
      <BotCard />
    </Stack>
  )
}

function SessionsTab() {
  const list = read(routes)
  return (
    <Stack gap="sm">
      <Heading level={3}>{`已拉起的会话（${list.length}）`}</Heading>
      {list.length === 0 ? (
        <EmptyState title="暂无会话" description="在企业微信里给机器人发一条消息，就会拉起一个会话。" icon="bot" />
      ) : (
        <Stack gap="xs">
          <Text muted size="xs">点击会话可在 Orca 中打开并聚焦。</Text>
          <List label="已拉起的会话">
            {list.map((route) => (
              <ListItem
                key={route.key}
                title={route.key.startsWith('group:') ? '群' : '单聊'}
                description={route.label}
                onPress={() => void openSession(route.sessionId)}
              >
                <Row gap="xs" wrap>
                  <Code>{route.sessionId}</Code>
                  {route.lastActivityAt ? <Text muted size="xs">最近：{when(route.lastActivityAt)}</Text> : null}
                </Row>
              </ListItem>
            ))}
          </List>
        </Stack>
      )}
    </Stack>
  )
}

function SettingsTab() {
  const values = read(draft)
  const changed = read(dirty)
  return (
    <Stack gap="md">
      <Switch
        label="允许任何会话（发送者仍需在白名单）"
        checked={values.allowAnyChat === true}
        onChange={(checked) => edit('allowAnyChat', checked)}
      />
      <Textarea
        label="允许的 userid（每行一个）"
        rows={4}
        value={line(values.allowUserIds)}
        onChange={(value) => edit('allowUserIds', value)}
        onSubmit={() => void saveSettings()}
      />
      <Textarea
        label="允许的群 chatid（每行一个）"
        rows={4}
        value={line(values.allowChatIds)}
        onChange={(value) => edit('allowChatIds', value)}
        onSubmit={() => void saveSettings()}
      />
      <Switch
        label="回复未授权者"
        checked={values.replyUnauthorized === true}
        onChange={(checked) => edit('replyUnauthorized', checked)}
      />
      <Row gap="xs">
        <Button variant="solid" disabled={!changed} onPress={() => void saveSettings()}>保存</Button>
        <Button variant="ghost" disabled={!changed} onPress={resetDraft}>还原</Button>
      </Row>
      <Text muted size="xs">文本框里按 Cmd+Enter 也能保存；保存后连接会按新白名单重启。</Text>
    </Stack>
  )
}

export default function Panel() {
  const where = read(scope)
  const current = read(tab)
  const error = read(failure)
  const inBot = where?.inBotWorkspace === true
  const otherBot = where?.focusedIsBot === true && !inBot
  const plain = !inBot && !otherBot
  return (
    <Stack gap="md">
      {plain ? (
        <Callout tone="neutral" title="这个工作区没有连接企业微信">
          {where?.bot ? `到 ${where.bot} 的工作区打开本面板，就能看到连接状态、会话和设置。` : '还没有绑定任何 bot。到某个 bot 的工作区打开本面板，点「绑定到当前 bot」。'}
        </Callout>
      ) : null}
      {otherBot ? <Button variant="solid" onPress={bindCurrent}>绑定到当前 bot</Button> : null}
      {inBot ? (
        <Tabs label="企业微信连接器" value={current} onChange={(value) => set(tab, value)}>
          <Tab value="connect" label="连接" icon="plug">
            <ConnectTab />
          </Tab>
          <Tab value="sessions" label="会话" icon="bot">
            <SessionsTab />
          </Tab>
          <Tab value="settings" label="设置" icon="settings">
            <SettingsTab />
          </Tab>
        </Tabs>
      ) : (
        <BotCard />
      )}
      {error ? <Callout tone="danger" title="出错了">{error}</Callout> : null}
    </Stack>
  )
}
