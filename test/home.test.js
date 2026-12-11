import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { prepareFxHome, resolveFxHome } from '../src/home.js'

const home = '/home/tester'

test('FX_HOME defaults to ~/.fx when unset or blank', () => {
  assert.equal(resolveFxHome({ env: {}, home }), join(home, '.fx'))
  assert.equal(resolveFxHome({ env: { FX_HOME: '   ' }, home }), join(home, '.fx'))
})

test('FX_HOME accepts an absolute folder', () => {
  assert.equal(resolveFxHome({ env: { FX_HOME: '/tmp/fx-test' }, home }), '/tmp/fx-test')
  assert.equal(resolveFxHome({ env: { FX_HOME: '/tmp/fx-test/../fx-test2' }, home }), '/tmp/fx-test2')
})

test('FX_HOME refuses a relative path, the root folder and the home folder', () => {
  assert.throws(() => resolveFxHome({ env: { FX_HOME: 'relative/path' }, home }), /absolute path/)
  assert.throws(() => resolveFxHome({ env: { FX_HOME: '/' }, home }), /root folder/)
  assert.throws(() => resolveFxHome({ env: { FX_HOME: home }, home }), /home folder/)
  assert.throws(() => resolveFxHome({ env: { FX_HOME: `${home}/` }, home }), /home folder/)
})

test('prepareFxHome creates the folders and sets FX_SESSIONS_DIR', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'fx-bot-home-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const env = { FX_HOME: join(base, 'fx') }

  const result = prepareFxHome({ env, home: join(base, 'user') })

  assert.equal(result.home, join(base, 'fx'))
  assert.equal(result.sessions, join(base, 'fx', 'sessions'))
  assert.equal(env.FX_SESSIONS_DIR, join(base, 'fx', 'sessions'))
  await access(result.sessions)

  const kept = prepareFxHome({ env: { FX_HOME: join(base, 'fx2'), FX_SESSIONS_DIR: join(base, 'mine') }, home: base })
  assert.equal(kept.sessions, join(base, 'mine'))
  await access(kept.sessions)
})
