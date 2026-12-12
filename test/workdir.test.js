import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'

import { prepareWorkDir, resolveInside, resolveWorkDir } from '../src/workdir.js'

const home = join(tmpdir(), 'fx-user-home')
const fxHome = join(home, '.fx')
const rmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }

test('FX_WORK_DIR defaults to <FX_HOME>/bot/workspace', () => {
  assert.equal(resolveWorkDir({ fxHome, env: {}, homeDir: home }), join(fxHome, 'bot', 'workspace'))
  assert.equal(resolveWorkDir({ fxHome, env: { FX_WORK_DIR: '  ' }, homeDir: home }), join(fxHome, 'bot', 'workspace'))
})

test('FX_WORK_DIR takes an absolute folder', () => {
  const folder = join(tmpdir(), 'fx-work')
  assert.equal(resolveWorkDir({ fxHome, env: { FX_WORK_DIR: folder }, homeDir: home }), resolve(folder))
  const throughParent = join(tmpdir(), 'fx-work', '..', 'fx-work2')
  assert.equal(resolveWorkDir({ fxHome, env: { FX_WORK_DIR: throughParent }, homeDir: home }), resolve(join(tmpdir(), 'fx-work2')))
})

test('FX_WORK_DIR refuses a relative path, the root folder and the home folder', () => {
  assert.throws(() => resolveWorkDir({ fxHome, env: { FX_WORK_DIR: join('relative', 'work') }, homeDir: home }), /absolute path/)
  assert.throws(() => resolveWorkDir({ fxHome, env: { FX_WORK_DIR: parse(home).root }, homeDir: home }), /root folder/)
  assert.throws(() => resolveWorkDir({ fxHome, env: { FX_WORK_DIR: home }, homeDir: home }), /home folder/)
})

test('prepareWorkDir creates the default folder under FX_HOME', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'fx-bot-work-'))
  t.after(() => rm(base, rmOptions))
  const dir = prepareWorkDir({ fxHome: join(base, 'fx'), env: {}, homeDir: join(base, 'user') })
  assert.equal(dir, join(base, 'fx', 'bot', 'workspace'))
  const listed = await mkdir(join(dir, 'sub'), { recursive: true })
  assert.equal(typeof listed, 'string')
})

test('resolveInside takes a relative path and refuses every escape', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'fx-bot-root-'))
  t.after(() => rm(base, rmOptions))
  const root = join(base, 'workspace')
  await mkdir(join(root, 'notes'), { recursive: true })
  await writeFile(join(base, 'outside.txt'), 'secret')

  assert.equal(resolveInside(root, 'notes/a.md'), join(root, 'notes', 'a.md'))
  assert.equal(resolveInside(root, './notes/a.md'), join(root, 'notes', 'a.md'))

  assert.throws(() => resolveInside(root, join(tmpdir(), 'outside.txt')), /relative to the workspace/)
  assert.throws(() => resolveInside(root, '../outside.txt'), /must not contain ".."/)
  assert.throws(() => resolveInside(root, 'notes/../../outside.txt'), /must not contain ".."/)
  assert.throws(() => resolveInside(root, '..'), /must not contain ".."/)
  assert.throws(() => resolveInside(root, ''), /non-empty string/)
  assert.throws(() => resolveInside(root, '.'), /must name a file/)

  // A link inside the workspace must not lead outside it.
  await symlink(base, join(root, 'escape'), 'junction')
  assert.throws(() => resolveInside(root, 'escape/outside.txt'), /through a symlink/)
  // A missing file under a link to the outside is refused too.
  assert.throws(() => resolveInside(root, 'escape/new/file.txt'), /through a symlink/)

  // Listing the root is allowed.
  assert.equal(resolveInside(root, '.', { allowRoot: true }), root)
})
