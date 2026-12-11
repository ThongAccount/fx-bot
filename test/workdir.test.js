import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { prepareWorkDir, resolveInside, resolveWorkDir } from '../src/workdir.js'

const home = '/home/tester'
const fxHome = '/home/tester/.fx'

test('FX_WORK_DIR defaults to <FX_HOME>/bot/workspace', () => {
  assert.equal(resolveWorkDir({ fxHome, env: {}, homeDir: home }), join(fxHome, 'bot', 'workspace'))
  assert.equal(resolveWorkDir({ fxHome, env: { FX_WORK_DIR: '  ' }, homeDir: home }), join(fxHome, 'bot', 'workspace'))
})

test('FX_WORK_DIR takes an absolute folder', () => {
  assert.equal(resolveWorkDir({ fxHome, env: { FX_WORK_DIR: '/tmp/work' }, homeDir: home }), '/tmp/work')
  assert.equal(resolveWorkDir({ fxHome, env: { FX_WORK_DIR: '/tmp/work/../work2' }, homeDir: home }), '/tmp/work2')
})

test('FX_WORK_DIR refuses a relative path, the root folder and the home folder', () => {
  assert.throws(() => resolveWorkDir({ fxHome, env: { FX_WORK_DIR: 'relative/work' }, homeDir: home }), /absolute path/)
  assert.throws(() => resolveWorkDir({ fxHome, env: { FX_WORK_DIR: '/' }, homeDir: home }), /root folder/)
  assert.throws(() => resolveWorkDir({ fxHome, env: { FX_WORK_DIR: home }, homeDir: home }), /home folder/)
})

test('prepareWorkDir creates the default folder under FX_HOME', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'fx-bot-work-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const dir = prepareWorkDir({ fxHome: join(base, 'fx'), env: {}, homeDir: join(base, 'user') })
  assert.equal(dir, join(base, 'fx', 'bot', 'workspace'))
  const listed = await mkdir(join(dir, 'sub'), { recursive: true })
  assert.equal(typeof listed, 'string')
})

test('resolveInside takes a relative path and refuses every escape', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'fx-bot-root-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'workspace')
  await mkdir(join(root, 'notes'), { recursive: true })
  await writeFile(join(base, 'outside.txt'), 'secret')

  assert.equal(resolveInside(root, 'notes/a.md'), join(root, 'notes', 'a.md'))
  assert.equal(resolveInside(root, './notes/a.md'), join(root, 'notes', 'a.md'))

  assert.throws(() => resolveInside(root, '/etc/passwd'), /relative to the workspace/)
  assert.throws(() => resolveInside(root, '../outside.txt'), /must not contain ".."/)
  assert.throws(() => resolveInside(root, 'notes/../../outside.txt'), /must not contain ".."/)
  assert.throws(() => resolveInside(root, '..'), /must not contain ".."/)
  assert.throws(() => resolveInside(root, ''), /non-empty string/)
  assert.throws(() => resolveInside(root, '.'), /must name a file/)

  // A link inside the workspace must not lead outside it.
  await symlink(base, join(root, 'escape'))
  assert.throws(() => resolveInside(root, 'escape/outside.txt'), /through a symlink/)
  // A missing file under a link to the outside is refused too.
  assert.throws(() => resolveInside(root, 'escape/new/file.txt'), /through a symlink/)

  // Listing the root is allowed.
  assert.equal(resolveInside(root, '.', { allowRoot: true }), root)
})
