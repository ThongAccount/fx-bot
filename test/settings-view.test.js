import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { settingsView } from '../src/settings-view.js'
import { createCompat } from '../src/dscompat.js'
import { openData } from '../src/data.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

test('settings-view reads the real folders, port and versions', () => {
  const view = settingsView({ env: { FX_HOME: '/tmp/fx-home-x', FX_MODEL: 'my-router-model', FX_WEB_PORT: '4100' }, argv: [] })
  assert.equal(view.defaultModel, 'my-router-model')
  assert.equal(view.defaultModelNote, null)
  assert.equal(view.dataDir, '/tmp/fx-home-x')
  assert.equal(view.sessionsDir, '/tmp/fx-home-x/sessions')
  assert.equal(view.workspaceDir, '/tmp/fx-home-x/bot/workspace')
  assert.equal(view.webHost, '127.0.0.1')
  assert.equal(view.webHostSource, 'default')
  assert.equal(view.webPort, 4100)
  assert.equal(view.webUrl, 'http://127.0.0.1:4100')
  assert.equal(view.lanUrl, null)
  assert.equal(view.appVersion, '0.0.1')
  assert.equal(view.libfxVersion, '0.0.20')
})

test('settings-view says a bot follows the group default when FX_MODEL is empty', () => {
  const view = settingsView({ env: { FX_HOME: '/tmp/fx-home-x' }, argv: [] })
  assert.equal(view.defaultModel, null)
  assert.match(view.defaultModelNote, /FX_MODEL is empty/)
  assert.match(view.defaultModelNote, /group default/)
  assert.equal(view.webPort, 3000)
})

test('settings-view honours --host and adds the LAN url for a wildcard host', () => {
  const view = settingsView({ env: { FX_HOME: '/tmp/fx-home-x', FX_WEB_PORT: '3000' }, argv: ['--host', '0.0.0.0'], lanAddress: '192.168.1.50' })
  assert.equal(view.webHost, '0.0.0.0')
  assert.equal(view.webHostSource, '--host')
  assert.equal(view.webUrl, 'http://0.0.0.0:3000')
  assert.equal(view.lanUrl, 'http://192.168.1.50:3000')
  const fromEnv = settingsView({ env: { FX_HOME: '/tmp/fx-home-x', FX_WEB_HOST: '0.0.0.0' }, argv: [], lanAddress: '10.0.0.9' })
  assert.equal(fromEnv.webHostSource, 'FX_WEB_HOST')
  assert.equal(fromEnv.lanUrl, 'http://10.0.0.9:3000')
})

test('settings-view respects FX_WORK_DIR and FX_SESSIONS_DIR', () => {
  const view = settingsView({ env: { FX_HOME: '/tmp/fx-home-x', FX_WORK_DIR: '/tmp/ws-x', FX_SESSIONS_DIR: '/tmp/sess-x' }, argv: [] })
  assert.equal(view.workspaceDir, '/tmp/ws-x')
  assert.equal(view.sessionsDir, '/tmp/sess-x')
})

test('settings-view endpoint serves the injected view unchanged', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fx-settings-'))
  const data = openData({ file: join(dir, 'bot.db') })
  t.after(() => { data.close(); rmSync(dir, { recursive: true, force: true }) })
  const run = async function* () {}
  const injected = settingsView({ env: { FX_HOME: '/tmp/fx-home-x', FX_MODEL: 'm1' }, argv: [], workDir: '/tmp/ws-x', port: 4321 })
  const compat = createCompat({ data, run, workspaceDir: '/tmp/ws-x', settings: injected })
  t.after(() => compat.close())
  const view = await compat.rpc('settings-view', {})
  assert.deepEqual(view, injected)
  assert.equal(view.workspaceDir, '/tmp/ws-x')
  assert.equal(view.webPort, 4321)
  // The fallback reads the real process.env, so set the variables it reads
  // to known values for this call and restore the shell values after. This
  // keeps the test true on a machine that exports FX_HOME and on one that
  // does not.
  const savedEnv = new Map()
  for (const name of ['FX_HOME', 'FX_MODEL', 'FX_WEB_HOST', 'FX_WEB_PORT', 'FX_WORK_DIR', 'FX_SESSIONS_DIR']) {
    savedEnv.set(name, process.env[name])
  }
  t.after(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  process.env.FX_HOME = join(dir, 'fx-home-ambient')
  process.env.FX_MODEL = 'ambient-model'
  delete process.env.FX_WEB_HOST
  process.env.FX_WEB_PORT = '4333'
  delete process.env.FX_WORK_DIR
  delete process.env.FX_SESSIONS_DIR
  const plain = createCompat({ data, run, workspaceDir: '/tmp/ws-plain' })
  t.after(() => plain.close())
  const fallback = await plain.rpc('settings-view', {})
  assert.equal(fallback.workspaceDir, '/tmp/ws-plain')
  assert.equal(fallback.dataDir, join(dir, 'fx-home-ambient'))
  assert.equal(fallback.defaultModel, 'ambient-model')
  assert.equal(fallback.webPort, 4333)
  assert.equal(fallback.webUrl, 'http://127.0.0.1:4333')
  assert.equal(fallback.appVersion, '0.0.1')
  assert.equal(fallback.libfxVersion, '0.0.20')
})

test('reference Settings endpoints serve fx-bot models, provider and folder', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fx-settings-ref-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const data = openData({ file: join(dir, 'bot.db') })
  t.after(() => data.close())
  data.createBot({ name: 'alpha', instructions: 'x', model: 'alpha-model' })
  data.createBot({ name: 'beta', instructions: 'x', model: null })
  const compat = createCompat({ data, run: async function* () {}, workspaceDir: '/tmp/ws-ref' })
  t.after(() => compat.close())

  const savedKey = process.env.OPENAI_API_KEY
  const savedModel = process.env.FX_MODEL
  t.after(() => {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = savedKey
    if (savedModel === undefined) delete process.env.FX_MODEL
    else process.env.FX_MODEL = savedModel
  })
  delete process.env.OPENAI_API_KEY
  process.env.FX_MODEL = 'env-model'

  const providers = await compat.rpc('providers', {})
  assert.equal(providers.available, true)
  assert.deepEqual(providers.addable, [])
  assert.equal(providers.providers.length, 1)
  assert.equal(providers.providers[0].id, 'fx-bot')
  assert.deepEqual(providers.providers[0].models.map((m) => m.id).sort(), ['alpha-model', 'env-model'])
  assert.equal(providers.providers[0].key.configured, false)

  process.env.OPENAI_API_KEY = 'sk-test'
  const withKey = await compat.rpc('providers', {})
  assert.equal(withKey.providers[0].key.configured, true)
  assert.equal(withKey.providers[0].key.writable, false)

  const models = await compat.rpc('models', {})
  assert.deepEqual(models.models.map((m) => m.ref).sort(), ['alpha-model', 'env-model'])

  const folders = await compat.rpc('folders', {})
  assert.equal(folders.folders.length, 1)
  assert.equal(folders.folders[0].current, true)
  assert.ok(folders.folders[0].path.endsWith('ws-ref') || folders.folders[0].path === '/tmp/ws-ref')
})
