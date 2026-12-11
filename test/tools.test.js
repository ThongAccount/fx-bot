import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { makeTools } from '../src/tools.js'

function fakeContext(bot, group = 'main') {
  return {
    signal: new AbortController().signal,
    executionId: 'exec_1',
    sessionId: 'wrun_test',
    context: { group, bot },
  }
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-tools-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const data = openData({ file: join(dir, 'bot', 'bot.db'), bots: ['chief', 'coder'], groups: ['main', 'side'] })
  t.after(() => data.close())
  const workDir = join(dir, 'workspace')
  await mkdir(workDir, { recursive: true })
  const tools = makeTools({ data, groups: ['main', 'side'], workDir })
  const byName = (name) => tools.find((tool) => tool.name === name)
  return { dir, data, workDir, tools, byName }
}

test('the tools write and read a group log with a fake context', async (t) => {
  const { byName } = await setup(t)
  const post = byName('post_to_group')
  const read = byName('read_group_history')

  const posted = await post.execute({ group: 'side', message: 'chief: schema is ready' }, fakeContext('chief'))
  assert.deepEqual(posted, { ok: true, group: 'side', from: 'chief', chars: 22 })

  await post.execute({ group: 'side', message: 'coder: tests pass' }, fakeContext('coder'))

  const result = JSON.parse(await read.execute({ group: 'side', limit: 5 }, fakeContext('chief')))
  assert.equal(result.group, 'side')
  assert.equal(result.count, 2)
  assert.equal(result.messages[1].text, 'coder: tests pass')
  assert.equal(result.messages[1].from, 'coder')
  assert.match(result.messages[1].at, /^\d{4}-\d{2}-\d{2}T/)

  const lastOne = JSON.parse(await read.execute({ group: 'side', limit: 1 }, fakeContext('chief')))
  assert.equal(lastOne.count, 1)
  assert.equal(lastOne.messages[0].from, 'coder')

  await assert.rejects(post.execute({ group: 'nope', message: 'hi' }, fakeContext('chief')), /Unknown group/)
  await assert.rejects(post.execute({ group: 'side', message: '  ' }, fakeContext('chief')), /non-empty/)
  await assert.rejects(read.execute({ group: 'nope' }, fakeContext('chief')), /Unknown group/)
})

test('all six tools set idempotent, and only the writers do', async (t) => {
  const { tools } = await setup(t)
  assert.deepEqual(tools.map((tool) => tool.name), [
    'post_to_group',
    'read_group_history',
    'list_files',
    'read_file',
    'write_file',
    'fetch_url',
  ])
  const flags = Object.fromEntries(tools.map((tool) => [tool.name, tool.idempotent]))
  assert.deepEqual(flags, {
    post_to_group: false,
    read_group_history: true,
    list_files: true,
    read_file: true,
    write_file: false,
    fetch_url: true,
  })
})

test('write_file, read_file and list_files work inside the workspace', async (t) => {
  const { byName, dir, workDir } = await setup(t)
  const write = byName('write_file')
  const read = byName('read_file')
  const list = byName('list_files')

  const wrote = JSON.parse(await write.execute({ path: 'notes/plan.md', content: '# Plan\nhello' }, fakeContext('coder')))
  assert.equal(wrote.ok, true)
  assert.equal(wrote.path, 'notes/plan.md')
  assert.equal(wrote.by, 'coder')
  assert.equal(wrote.group, 'main')
  assert.equal(wrote.message, 'coder wrote notes/plan.md')
  assert.equal(wrote.bytes, 12)

  const readBack = JSON.parse(await read.execute({ path: 'notes/plan.md' }, fakeContext('chief')))
  assert.equal(readBack.ok, true)
  assert.equal(readBack.text, '# Plan\nhello')
  assert.equal(readBack.truncated, false)

  const listed = JSON.parse(await list.execute({ depth: 2 }, fakeContext('chief')))
  assert.equal(listed.ok, true)
  assert.deepEqual(
    listed.entries.map((entry) => `${entry.type}:${entry.path}`),
    ['folder:notes', 'file:notes/plan.md'],
  )

  // Depth is capped at 3: a fourth level stays out.
  await write.execute({ path: 'a/b/c/d/deep.txt', content: 'deep' }, fakeContext('coder'))
  const shallow = JSON.parse(await list.execute({ path: 'a', depth: 9 }, fakeContext('chief')))
  assert.deepEqual(
    shallow.entries.map((entry) => entry.path),
    ['a/b', 'a/b/c', 'a/b/c/d'],
  )

  // A long file comes back cut, with a note.
  await write.execute({ path: 'big.txt', content: 'y'.repeat(70 * 1024) }, fakeContext('coder'))
  const cut = JSON.parse(await read.execute({ path: 'big.txt' }, fakeContext('chief')))
  assert.equal(cut.truncated, true)
  assert.equal(cut.totalBytes, 70 * 1024)
  // The JSON wrapper costs a little, so the text is just under the 64 KiB cap.
  assert.ok(cut.bytes <= 64 * 1024, `bytes ${cut.bytes}`)
  assert.ok(cut.bytes > 60_000, `bytes ${cut.bytes}`)
  assert.equal(cut.text.length, cut.bytes)

  await access(join(workDir, 'notes', 'plan.md'))
  assert.ok(dir)
})

test('the file tools refuse an escape and return the error to the model', async (t) => {
  const { byName, dir } = await setup(t)
  const write = byName('write_file')
  const read = byName('read_file')
  const list = byName('list_files')

  const cases = [
    ['/etc/passwd', /relative to the workspace/],
    ['../outside.txt', /must not contain "\.\."/],
    ['notes/../../outside.txt', /must not contain "\.\."/],
    ['', /non-empty string/],
  ]
  for (const [path, pattern] of cases) {
    const result = JSON.parse(await read.execute({ path }, fakeContext('chief')))
    assert.equal(result.ok, false, `read ${JSON.stringify(path)} must be refused`)
    assert.match(result.error, pattern)
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(result)))
  }

  const badWrite = JSON.parse(await write.execute({ path: '../escape.txt', content: 'x' }, fakeContext('coder')))
  assert.equal(badWrite.ok, false)
  assert.match(badWrite.error, /must not contain "\.\."/)

  const badList = JSON.parse(await list.execute({ path: '/tmp' }, fakeContext('chief')))
  assert.equal(badList.ok, false)
  assert.match(badList.error, /relative to the workspace/)

  await assert.rejects(access(join(dir, 'escape.txt')), /ENOENT/)

  const missing = JSON.parse(await read.execute({ path: 'notes/none.md' }, fakeContext('chief')))
  assert.equal(missing.ok, false)
  assert.match(missing.error, /no such file/)

  const tooBig = JSON.parse(
    await write.execute({ path: 'huge.txt', content: 'z'.repeat(256 * 1024 + 1) }, fakeContext('coder')),
  )
  assert.equal(tooBig.ok, false)
  assert.match(tooBig.error, /byte limit/)
})

test('a symlink inside the workspace cannot be read through', async (t) => {
  const { byName, dir } = await setup(t)
  const { symlink, writeFile } = await import('node:fs/promises')
  await writeFile(join(dir, 'secret.txt'), 'outside')
  await symlink(dir, join(dir, 'workspace', 'link'))

  const read = byName('read_file')
  const result = JSON.parse(await read.execute({ path: 'link/secret.txt' }, fakeContext('chief')))
  assert.equal(result.ok, false)
  assert.match(result.error, /through a symlink/)

  const listed = JSON.parse(await byName('list_files').execute({ depth: 2 }, fakeContext('chief')))
  assert.equal(listed.entries.some((entry) => entry.type === 'link'), true)
})
