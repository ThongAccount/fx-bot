import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { makeTools } from '../src/tools.js'

const NAMES = [
  'post_to_group',
  'read_group_history',
  'list_files',
  'read_file',
  'write_file',
  'fetch_url',
  'manage_bot',
  'manage_group',
  'remember',
  'recall',
]

function fakeContext(bot, group = 'main') {
  return {
    signal: new AbortController().signal,
    executionId: 'exec_1',
    sessionId: 'wrun_test',
    context: { group, bot },
  }
}

const rmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-tools-'))
  const data = openData({ file: join(dir, 'bot', 'bot.db') })
  // Close first, remove last: after hooks run in the order they are added,
  // and Windows cannot delete a folder while its database is open.
  t.after(() => data.close())
  t.after(() => rm(dir, rmOptions))

  data.createBot({ name: 'chief', instructions: 'Plan the work.' })
  data.createBot({ name: 'coder', instructions: 'Build the work.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.addMember('main', 'coder')
  data.createGroup({ name: 'side', adminBot: 'chief' })

  const workDir = join(dir, 'workspace')
  await mkdir(workDir, { recursive: true })
  const tools = makeTools({ data, workDir, askApproval: async () => true })
  const byName = (name) => tools.find((tool) => tool.name === name)
  return { dir, data, workDir, tools, byName }
}

test('the group tools write and read a group log with a fake context', async (t) => {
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

  await assert.rejects(post.execute({ group: 'nope', message: 'hi' }, fakeContext('chief')), /no such group/)
  await assert.rejects(post.execute({ group: 'side', message: '  ' }, fakeContext('chief')), /non-empty/)
  await assert.rejects(read.execute({ group: 'nope' }, fakeContext('chief')), /no such group/)
})

test('all ten tools set idempotent, and only the writers do', async (t) => {
  const { tools } = await setup(t)
  assert.deepEqual(tools.map((tool) => tool.name), NAMES)
  const flags = Object.fromEntries(tools.map((tool) => [tool.name, tool.idempotent]))
  assert.deepEqual(flags, {
    post_to_group: false,
    read_group_history: true,
    list_files: true,
    read_file: true,
    write_file: false,
    fetch_url: true,
    manage_bot: false,
    manage_group: false,
    remember: false,
    recall: true,
  })
})

test('write_file, read_file and list_files work inside the workspace', async (t) => {
  const { byName, dir, workDir } = await setup(t)
  const write = byName('write_file')
  const read = byName('read_file')
  const list = byName('list_files')

  const wrote = JSON.parse(await write.execute({ path: 'notes/plan.md', content: '# Plan\nhello' }, fakeContext('coder')))
  assert.equal(wrote.ok, true)
  assert.equal(wrote.mode, 'replace')
  assert.equal(wrote.path, 'notes/plan.md')
  assert.equal(wrote.by, 'coder')
  assert.equal(wrote.group, 'main')
  assert.equal(wrote.message, 'coder wrote notes/plan.md')
  assert.equal(wrote.bytes, 12)

  const appended = JSON.parse(
    await write.execute({ path: 'notes/plan.md', content: '\nmore', mode: 'append' }, fakeContext('coder')),
  )
  assert.equal(appended.ok, true)
  assert.equal(appended.mode, 'append')
  assert.equal(appended.message, 'coder appended to notes/plan.md')
  assert.equal(appended.bytes, 5)

  const readBack = JSON.parse(await read.execute({ path: 'notes/plan.md' }, fakeContext('chief')))
  assert.equal(readBack.ok, true)
  assert.equal(readBack.text, '# Plan\nhello\nmore')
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

  // The default read is 16 KiB, and a long file comes back cut, with a note.
  await write.execute({ path: 'big.txt', content: 'y'.repeat(70 * 1024) }, fakeContext('coder'))
  const cut = JSON.parse(await read.execute({ path: 'big.txt' }, fakeContext('chief')))
  assert.equal(cut.truncated, true)
  assert.equal(cut.totalBytes, 70 * 1024)
  assert.ok(cut.bytes <= 16 * 1024, `bytes ${cut.bytes}`)
  assert.ok(cut.bytes > 15_000, `bytes ${cut.bytes}`)

  // maxBytes can ask for more, up to 64 KiB.
  const more = JSON.parse(await read.execute({ path: 'big.txt', maxBytes: 64 * 1024 }, fakeContext('chief')))
  assert.ok(more.bytes > 16 * 1024)

  await access(join(workDir, 'notes', 'plan.md'))
  assert.ok(dir)
})

test('the file tools refuse an escape and return the error to the model', async (t) => {
  const { byName, dir } = await setup(t)
  const write = byName('write_file')
  const read = byName('read_file')
  const list = byName('list_files')

  const cases = [
    [join(tmpdir(), 'outside.txt'), /relative to the workspace/],
    ['../outside.txt', /must not contain "\.\."/],
    ['notes/../../outside.txt', /must not contain "\.\."/],
    ['', /non-empty string/],
  ]
  for (const [path, pattern] of cases) {
    const result = JSON.parse(await read.execute({ path }, fakeContext('chief')))
    assert.equal(result.ok, false, `read ${JSON.stringify(path)} must be refused`)
    assert.match(result.error, pattern)
  }

  const badWrite = JSON.parse(await write.execute({ path: '../escape.txt', content: 'x' }, fakeContext('coder')))
  assert.equal(badWrite.ok, false)
  assert.match(badWrite.error, /must not contain "\.\."/)

  const badMode = JSON.parse(
    await write.execute({ path: 'x.txt', content: 'x', mode: 'truncate' }, fakeContext('coder')),
  )
  assert.equal(badMode.ok, false)
  assert.match(badMode.error, /mode/)

  const badList = JSON.parse(await list.execute({ path: tmpdir() }, fakeContext('chief')))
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
  await writeFile(join(dir, 'secret.txt'), 'outside')
  await symlink(dir, join(dir, 'workspace', 'link'), 'junction')

  const read = byName('read_file')
  const result = JSON.parse(await read.execute({ path: 'link/secret.txt' }, fakeContext('chief')))
  assert.equal(result.ok, false)
  assert.match(result.error, /through a symlink/)

  const listed = JSON.parse(await byName('list_files').execute({ depth: 2 }, fakeContext('chief')))
  assert.equal(listed.entries.some((entry) => entry.type === 'link'), true)
})

test('manage_bot lists, creates and updates, and a new bot has no model', async (t) => {
  const { byName } = await setup(t)
  const manage = byName('manage_bot')

  const created = JSON.parse(
    await manage.execute(
      { action: 'create', name: 'planner', instructions: 'Plan small steps.' },
      fakeContext('coder'),
    ),
  )
  assert.equal(created.ok, true)
  assert.equal(created.bot.name, 'planner')
  assert.equal(created.bot.model, null)
  assert.equal(created.bot.modelSource, 'FX_MODEL')

  const withModel = JSON.parse(
    await manage.execute(
      { action: 'create', name: 'writer', instructions: 'Write.', model: 'big-model' },
      fakeContext('coder'),
    ),
  )
  assert.equal(withModel.bot.model, 'big-model')

  const updated = JSON.parse(
    await manage.execute({ action: 'update', name: 'planner', model: 'small-model' }, fakeContext('coder')),
  )
  assert.equal(updated.bot.model, 'small-model')

  const cleared = JSON.parse(
    await manage.execute({ action: 'update', name: 'planner', model: null }, fakeContext('coder')),
  )
  assert.equal(cleared.bot.model, null)

  const list = JSON.parse(await manage.execute({ action: 'list' }, fakeContext('coder')))
  assert.deepEqual(list.bots.map((bot) => bot.name), ['chief', 'coder', 'planner', 'writer'])
  assert.equal(list.bots.find((bot) => bot.name === 'planner').model, null)

  const duplicate = JSON.parse(
    await manage.execute({ action: 'create', name: 'coder', instructions: 'again' }, fakeContext('coder')),
  )
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.error, /already exists/)

  const noInstructions = JSON.parse(
    await manage.execute({ action: 'create', name: 'ghost' }, fakeContext('coder')),
  )
  assert.equal(noInstructions.ok, false)

  const badAction = JSON.parse(await manage.execute({ action: 'delete', name: 'coder' }, fakeContext('coder')))
  assert.equal(badAction.ok, false)
  assert.match(badAction.error, /action must be/)
})

test('manage_group: the admin may act, any other bot is refused', async (t) => {
  const { byName } = await setup(t)
  const manage = byName('manage_group')

  // Any bot may create a group, and is its admin unless bot names another.
  const created = JSON.parse(
    await manage.execute({ action: 'create', group: 'build', bot: 'coder' }, fakeContext('coder')),
  )
  assert.equal(created.ok, true)
  assert.equal(created.group.adminBot, 'coder')
  assert.deepEqual(created.group.members, ['coder'])

  await manage.execute({ action: 'add_member', group: 'main', bot: 'chief' }, fakeContext('chief'))

  for (const action of ['add_member', 'remove_member', 'set_admin', 'set_reply_mode']) {
    const refused = JSON.parse(
      await manage.execute(
        { action, group: 'main', bot: 'coder', reply_mode: 'all' },
        fakeContext('coder'),
      ),
    )
    assert.equal(refused.ok, false, `${action} must be refused to a non-admin`)
    assert.equal(refused.error, 'only the admin of main can do that')
  }

  const added = JSON.parse(
    await manage.execute({ action: 'add_member', group: 'main', bot: 'planner' }, fakeContext('chief')),
  )
  assert.equal(added.ok, false, 'planner does not exist yet')

  await byName('manage_bot').execute(
    { action: 'create', name: 'planner', instructions: 'Plan.' },
    fakeContext('chief'),
  )

  const joined = JSON.parse(
    await manage.execute({ action: 'add_member', group: 'main', bot: 'planner' }, fakeContext('chief')),
  )
  assert.equal(joined.ok, true)
  assert.deepEqual(joined.group.members, ['chief', 'coder', 'planner'])

  const mode = JSON.parse(
    await manage.execute({ action: 'set_reply_mode', group: 'main', reply_mode: 'all' }, fakeContext('chief')),
  )
  assert.equal(mode.ok, true)
  assert.equal(mode.group.replyMode, 'all')

  const left = JSON.parse(
    await manage.execute({ action: 'remove_member', group: 'main', bot: 'planner' }, fakeContext('chief')),
  )
  assert.equal(left.ok, true)
  assert.deepEqual(left.group.members, ['chief', 'coder'])

  const promoted = JSON.parse(
    await manage.execute({ action: 'set_admin', group: 'main', bot: 'coder' }, fakeContext('chief')),
  )
  assert.equal(promoted.ok, true)
  assert.equal(promoted.group.adminBot, 'coder')

  const oldAdmin = JSON.parse(
    await manage.execute({ action: 'set_reply_mode', group: 'main', reply_mode: 'admin' }, fakeContext('chief')),
  )
  assert.equal(oldAdmin.ok, false, 'the old admin lost the right')

  const list = JSON.parse(await manage.execute({ action: 'list' }, fakeContext('coder')))
  assert.deepEqual(list.groups.map((group) => group.name), ['build', 'main', 'side'])
  assert.equal(list.groups.find((group) => group.name === 'main').adminBot, 'coder')
})

test('remember then recall finds the note; a private note stays private', async (t) => {
  const { byName } = await setup(t)
  const remember = byName('remember')
  const recall = byName('recall')

  const saved = JSON.parse(
    await remember.execute({ text: 'use tabs, not spaces', shared: true }, fakeContext('chief')),
  )
  assert.equal(saved.ok, true)
  assert.equal(saved.shared, true)
  assert.equal(saved.group, 'main')

  const shared = JSON.parse(await recall.execute({ query: 'tabs' }, fakeContext('coder')))
  assert.equal(shared.count, 1)
  assert.equal(shared.notes[0].text, 'use tabs, not spaces')
  assert.equal(shared.notes[0].group, 'main')

  const secret = JSON.parse(await remember.execute({ text: 'the key is under the mat' }, fakeContext('chief')))
  assert.equal(secret.shared, false)
  assert.equal(secret.group, null)

  const other = JSON.parse(await recall.execute({ query: 'key' }, fakeContext('coder')))
  assert.equal(other.count, 0, 'a private note is not visible to another bot')

  const own = JSON.parse(await recall.execute({ query: 'key' }, fakeContext('chief')))
  assert.equal(own.count, 1)
  assert.equal(own.notes[0].group, null)

  const newest = JSON.parse(await recall.execute({}, fakeContext('chief')))
  assert.equal(newest.count, 2)
  assert.equal(newest.notes[0].text, 'the key is under the mat', 'newest first')

  const tooBig = JSON.parse(
    await remember.execute({ text: 'x'.repeat(4 * 1024 + 1) }, fakeContext('chief')),
  )
  assert.equal(tooBig.ok, false)
  assert.match(tooBig.error, /over 4096 bytes/)
})

test('recall caps the result at 8 KiB and the limit at 20', async (t) => {
  const { byName } = await setup(t)
  const remember = byName('remember')
  const recall = byName('recall')

  const chunk = 'z'.repeat(2000)
  for (let i = 0; i < 6; i += 1) {
    await remember.execute({ text: `${i} ${chunk}`, shared: true }, fakeContext('chief'))
  }

  const big = await recall.execute({}, fakeContext('coder'))
  assert.ok(Buffer.byteLength(big, 'utf8') <= 8 * 1024, `result is ${Buffer.byteLength(big, 'utf8')} bytes`)
  const parsed = JSON.parse(big)
  assert.equal(parsed.ok, true)
  assert.ok(parsed.dropped > 0, 'old notes were dropped to stay small')
  assert.equal(parsed.count, 6)

  const capped = JSON.parse(await recall.execute({ limit: 500 }, fakeContext('coder')))
  assert.ok(capped.notes.length <= 20)
})

test('remember tool result names the save so the memory chip shows it changed', async (t) => {
  const { byName } = await setup(t)
  const remember = byName('remember')
  const saved = JSON.parse(await remember.execute({ text: 'owner is testing fx-bot' }, fakeContext('chief')))
  assert.equal(saved.ok, true)
  assert.match(saved.message, /^Saved to/)
  const shared = JSON.parse(await remember.execute({ text: 'team note', shared: true }, fakeContext('chief')))
  assert.match(shared.message, /^Saved to/)
})
