import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openData } from '../src/data.js'
import { createCompat } from '../src/dscompat.js'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-settings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'bot.db')
  const data = openData({ file })
  data.createBot({ name: 'chief', instructions: 'You are chief.' })
  data.createGroup({ name: 'main', adminBot: 'chief', replyMode: 'admin' })
  const compat = createCompat({ data, run: async function* () {}, workspaceDir: dir })
  t.after(() => data.close())
  return { data, compat, file, dir }
}

test('set-prefs persists appearance, theme and memory limits across re-open', async (t) => {
  const { compat, file } = setup(t)
  const prefs = await compat.rpc('set-prefs', { theme: 'mono', accent: '#112233', appearance: { density: 'roomy' }, memoryLimits: { bot: 500000 }, backgroundAfterSec: null })
  assert.equal(prefs.theme, 'mono')
  assert.equal(prefs.accent, '#112233')
  assert.equal(prefs.appearance.density, 'roomy')
  assert.equal(prefs.memoryLimits.bot, 500000)
  assert.equal('backgroundAfterSec' in prefs, false)
  const state = await compat.rpc('state', {})
  assert.equal(state.prefs.theme, 'mono')
  const reopened = openData({ file })
  t.after(() => reopened.close())
  assert.equal(reopened.getKv('prefs').theme, 'mono')
})

test('set-prefs rejects an unknown theme and a bad accent', async (t) => {
  const { compat } = setup(t)
  await assert.rejects(compat.rpc('set-prefs', { theme: 'nope' }), (e) => e.code === 'bot/invalid')
  await assert.rejects(compat.rpc('set-prefs', { accent: 'red' }), (e) => e.code === 'bot/invalid')
})

test('rename-theme renames a custom theme and keeps its colors', async (t) => {
  const { compat } = setup(t)
  const id = 'my-theme1'
  await compat.rpc('set-prefs', { themes: { [id]: { label: 'My theme 1', light: { accent: '#112233', bg: '#ffffff', text: '#000000', sidebar: '#eeeeee', bubble: '#f0f0f0', card: '#ffffff', user: '#112233', userText: '#ffffff' }, dark: { accent: '#112233', bg: '#000000', text: '#ffffff', sidebar: '#111111', bubble: '#222222', card: '#111111', user: '#112233', userText: '#ffffff' }, own: true } } })
  const prefs = await compat.rpc('rename-theme', { id, label: 'Renamed theme' })
  assert.equal(prefs.themes[id].label, 'Renamed theme')
  assert.equal(prefs.themes[id].light.bg, '#ffffff')
  // partial rename via set-prefs also works
  const prefs2 = await compat.rpc('set-prefs', { themes: { [id]: { label: 'Partially renamed' } } })
  assert.equal(prefs2.themes[id].label, 'Partially renamed')
  assert.equal(prefs2.themes[id].light.bg, '#ffffff')
  await assert.rejects(compat.rpc('rename-theme', { id: 'my-nope', label: 'x' }), (e) => e.code === 'bot/not-found')
})

test('background-add returns a 64-hex id and background-picture reads it back', async (t) => {
  const { compat } = setup(t)
  const image = 'data:image/png;base64,iVBORw0KGgo='
  const id = await compat.rpc('background-add', { image })
  assert.match(id, /^[0-9a-f]{64}$/)
  const got = await compat.rpc('background-picture', { id })
  assert.equal(got.image, image)
})

test('api tokens are created hashed, shown once, and listed without the hash', async (t) => {
  const { compat } = setup(t)
  const created = await compat.rpc('api-token-create', { name: 'ci', scopes: ['chat'], botIds: ['bot:chief'] })
  assert.ok(created.token.startsWith('fx_'))
  assert.equal(created.meta.name, 'ci')
  assert.equal('hash' in created.meta, false)
  const state = await compat.rpc('api-set', { enabled: true })
  assert.equal(state.enabled, true)
  assert.equal(state.tokens.length, 1)
  assert.equal(state.tokens[0].prefix, created.token.slice(0, 10))
  assert.equal('hash' in state.tokens[0], false)
  const paused = await compat.rpc('api-token-update', { keyId: created.meta.keyId, paused: true })
  assert.equal(paused.paused, true)
  assert.equal(await compat.rpc('api-token-revoke', { keyId: created.meta.keyId }), true)
  const after = await compat.rpc('api-set', {})
  assert.equal(after.tokens.length, 0)
})

test('account, presets, engine settings, plugins, diagnostics and add-agent answer', async (t) => {
  const { compat } = setup(t)
  const account = await compat.rpc('engine-account-state', {})
  assert.equal(account.available, true)
  assert.ok(account.view.status)
  const presets = await compat.rpc('engine-presets-list', {})
  assert.equal(presets.presets.some((p) => p.isDefault), true)
  assert.equal(presets.writable, true)
  const settings = await compat.rpc('engine-settings-list', {})
  assert.ok(settings.namespaces.some((n) => n.ns === 'web-deepseek-api'))
  const mutated = await compat.rpc('engine-settings-mutate', { ns: 'web-deepseek-api', ops: [{ op: 'set', path: ['count'], value: 20 }] })
  assert.equal(mutated.value.count, 20)
  const inventory = await compat.rpc('engine-plugins-inventory', {})
  assert.equal(inventory.available, true)
  const plugins = await compat.rpc('plugins-list', {})
  assert.ok(Array.isArray(plugins.plugins))
  const diag = await compat.rpc('diagnostics', {})
  assert.ok(Array.isArray(diag.entries))
  const agent = await compat.rpc('add-agent', { name: 'helper', agentPreset: 'standard' })
  assert.equal(agent.id, 'bot:helper')
  assert.equal(agent.sessions[0], 'dm:helper')
  const phone = await compat.rpc('phone-set', { on: true, mode: 'official' })
  assert.equal(phone.on, true)
  const computer = await compat.rpc('computer-set-level', { botId: 'bot:chief', level: 'view' })
  assert.equal(computer.bots.chief.level, 'view')
  const services = await compat.rpc('deepseek-services', {})
  assert.ok(services.preferences)
  const local = await compat.rpc('local-agents', {})
  assert.ok(Array.isArray(local.detected))
  const update = await compat.rpc('update-check', {})
  assert.ok(update.current)
})

test('local-agents response has detected, profiles and custom arrays', async (t) => {
  const { compat } = setup(t)
  const view = await compat.rpc('local-agents', {})
  assert.equal(view.available, true)
  assert.ok(Array.isArray(view.detected))
  assert.ok(Array.isArray(view.profiles))
  assert.ok(Array.isArray(view.custom))
  assert.equal(view.custom.length, 0)
})

test('local-agents custom agents can be added and removed', async (t) => {
  const { compat } = setup(t)
  const added = await compat.rpc('local-agent-add', { name: 'my-agent', command: 'my-agent', args: ['acp'] })
  assert.equal(added.name, 'my-agent')
  const view = await compat.rpc('local-agents', {})
  assert.equal(view.custom.length, 1)
  assert.equal(view.custom[0].name, 'my-agent')
  assert.equal(view.custom[0].command, 'my-agent')
  assert.deepEqual(view.custom[0].args, ['acp'])
  assert.ok(view.custom[0].id)
  await compat.rpc('local-agent-update', { id: view.custom[0].id, name: 'renamed', command: 'my-agent', args: [] })
  const updated = await compat.rpc('local-agents', {})
  assert.equal(updated.custom[0].name, 'renamed')
  assert.deepEqual(updated.custom[0].args, [])
  await compat.rpc('local-agent-remove', { id: view.custom[0].id })
  const after = await compat.rpc('local-agents', {})
  assert.equal(after.custom.length, 0)
})

test('local-agents page does not crash when custom is missing', async (t) => {
  const { data, compat } = setup(t)
  data.setKv('localAgents', { available: true, detected: [], profiles: [] })
  const view = await compat.rpc('local-agents', {})
  assert.ok(Array.isArray(view.custom))
})
