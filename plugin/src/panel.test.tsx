import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const scope = { inBotWorkspace: true, focusedWorkspace: 'duty-bot', bot: 'duty-bot', focusedIsBot: true }

const requests = {
  status: { status: '企微 已连接', bot: 'duty-bot', autoBind: 'bot', routes: 1, lastError: null, credentials: true },
  scope,
  settings: { settings: { allowAnyChat: true, allowUserIds: 'user-1', allowChatIds: '', replyUnauthorized: false } },
  routes: { routes: [{ key: 'group:g1', sessionId: 'sess-1', label: '企微-群', source: 'auto', createdAt: '' }] },
  toggle: { paused: true, status: '企微 已暂停' },
  reconnect: { status: '企微 已连接', lastError: null },
  'attach-bot': { message: '已把企微工具挂到 duty-bot。' },
  'bind-bot': { bot: 'duty-bot', bots: [], scope },
  'qr-start': { pageUrl: 'https://work.weixin.qq.com/ai/qc/gen?scode=abc' },
  'qr-cancel': { ok: true },
  unbind: { bound: false, status: '企微 未绑定', message: '已取消绑定，企微长连接已断开。' },
  'set-setting': { ok: true },
}

function asked(view: { host: { callsOf(method: string): unknown[] } }, name: string): Array<{ input?: unknown }> {
  return (view.host.callsOf('plugin.request') as Array<{ name: string; input?: unknown }>).filter((call) => call.name === name)
}

test('the bound bot shows the three domains', async () => {
  const view = await mount(panel, { host: mockHost({ requests }) })
  assert.ok(view.find({ type: 'Tab', label: '连接' }))
  assert.ok(view.find({ type: 'Tab', label: '会话' }))
  assert.ok(view.find({ type: 'Tab', label: '设置' }))
  assert.ok(view.find({ text: '企微 已连接' }))
  assert.ok(view.find({ text: '取消绑定' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('the session tab lists the routes that were pulled up', async () => {
  const view = await mount(panel, { host: mockHost({ requests }) })
  await view.select({ type: 'Tabs' }, 'sessions')
  assert.equal(view.find({ type: 'Code' })?.text, 'sess-1')
  assert.ok(view.find({ text: '已拉起的会话（1）' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('an unbound bot opens the WeCom scan page, and the scan can be cancelled', async () => {
  const view = await mount(panel, {
    host: mockHost({ requests: { ...requests, status: { ...requests.status, credentials: false, status: '企微 未绑定' } } }),
  })
  await view.press({ text: '扫码绑定企微机器人' })
  assert.equal(asked(view, 'qr-start').length, 1)
  assert.deepEqual(view.host.callsOf('shell.openExternal'), [{ url: 'https://work.weixin.qq.com/ai/qc/gen?scode=abc' }])
  assert.ok(view.find({ text: /在浏览器打开的企微扫码页/ }))
  await view.press({ text: '取消扫码' })
  assert.equal(asked(view, 'qr-cancel').length, 1)
  assert.equal(view.find({ text: /在浏览器打开的企微扫码页/ }), null)
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('settings are saved only when they changed', async () => {
  const view = await mount(panel, { host: mockHost({ requests }) })
  await view.select({ type: 'Tabs' }, 'settings')
  assert.equal(view.find({ text: '保存' })?.disabled, true)
  assert.equal(asked(view, 'set-setting').length, 0)
  await view.toggle({ type: 'Switch', label: '回复未授权者' })
  await view.press({ text: '保存' })
  assert.deepEqual(
    asked(view, 'set-setting').map((call) => call.input),
    [{ key: 'replyUnauthorized', value: true }],
  )
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
