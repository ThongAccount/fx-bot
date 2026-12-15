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
  const plain = createCompat({ data, run, workspaceDir: '/tmp/ws-plain' })
  t.after(() => plain.close())
  const fallback = await plain.rpc('settings-view', {})
  assert.equal(fallback.workspaceDir, '/tmp/ws-plain')
  assert.ok(fallback.dataDir.endsWith(join('.fx')) || fallback.dataDir.includes('fx-home'))
  assert.equal(fallback.appVersion, '0.0.1')
})
