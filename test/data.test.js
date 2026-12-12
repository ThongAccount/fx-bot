import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { seedTeam } from '../src/seed.js'

const rmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }

async function tempFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-data-'))
  // Do not register the removal here. After hooks run in the order they are
  // added, so each test adds its close hook first and this removal last.
  // On Windows a folder cannot be deleted while its database is open.
  const remove = () => rm(dir, rmOptions)
  return { file: join(dir, 'bot', 'bot.db'), remove }
}

test('the session index keeps one id per group+bot, on disk', async (t) => {
  const { file, remove } = await tempFile(t)

  const first = openData({ file })
  assert.equal(first.getSessionId('main', 'chief'), null)

  first.setSessionId('main', 'chief', 'wrun_test0000000001')
  first.setSessionId('side', 'coder', 'wrun_test0000000002')
  assert.equal(first.getSessionId('main', 'chief'), 'wrun_test0000000001')
  assert.equal(first.getSessionId('main', 'coder'), null)
  first.close()

  // A restart opens the same file and reads the same ids.
  const second = openData({ file })
  t.after(() => second.close())
  t.after(remove)
  assert.equal(second.getSessionId('main', 'chief'), 'wrun_test0000000001')
  assert.equal(second.getSessionId('side', 'coder'), 'wrun_test0000000002')

  // One row per group+bot, so a new id replaces the old one.
  second.setSessionId('main', 'chief', 'wrun_test0000000003')
  assert.equal(second.getSessionId('main', 'chief'), 'wrun_test0000000003')
})

test('the message log keeps order and a limit per group', async (t) => {
  const { file, remove } = await tempFile(t)
  const data = openData({ file })
  t.after(() => data.close())
  t.after(remove)

  data.createBot({ name: 'chief', instructions: 'plan' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.createGroup({ name: 'side', adminBot: 'chief' })

  data.appendMessage('side', 'chief', 'first')
  data.appendMessage('side', 'coder', 'second')
  data.appendMessage('side', 'chief', 'third')
  data.appendMessage('main', 'chief', 'other group')

  const lastTwo = data.recentMessages('side', 2)
  assert.deepEqual(
    lastTwo.map((row) => row.text),
    ['second', 'third'],
  )
  assert.equal(lastTwo[0].author, 'coder')
  assert.match(lastTwo[0].created_at, /^\d{4}-\d{2}-\d{2}T/)

  assert.equal(data.recentMessages('side', 10).length, 3)
  assert.equal(data.recentMessages('nope', 10).length, 0)

  assert.deepEqual(data.listGroups().map((row) => row.name), ['main', 'side'])
  assert.throws(() => data.appendMessage('side', 'chief', '  '), /non-empty/)
  assert.throws(() => data.getSessionId('bad group', 'chief'), /group must be/)
})

test('bots, groups and members live in SQL', async (t) => {
  const { file, remove } = await tempFile(t)
  const data = openData({ file })
  t.after(() => data.close())
  t.after(remove)

  const chief = data.createBot({ name: 'chief', instructions: 'plan', model: 'small-model' })
  assert.equal(chief.model, 'small-model')
  const coder = data.createBot({ name: 'coder', instructions: 'build' })
  assert.equal(coder.model, null, 'no model means FX_MODEL')

  assert.throws(() => data.createBot({ name: 'chief', instructions: 'again' }), /already exists/)
  assert.throws(() => data.createBot({ name: 'Bad Name', instructions: 'x' }), /letters/)

  const main = data.createGroup({ name: 'main', adminBot: 'chief', replyMode: 'admin' })
  assert.equal(main.adminBot, 'chief')
  assert.equal(main.replyMode, 'admin')
  assert.deepEqual(data.listMembers('main').map((row) => row.bot), ['chief'])

  assert.equal(data.addMember('main', 'coder'), true)
  assert.equal(data.addMember('main', 'coder'), false, 'a second join changes nothing')
  assert.deepEqual(data.listMembers('main').map((row) => row.bot), ['chief', 'coder'])
  assert.deepEqual(data.groupsForBot('coder'), ['main'])

  data.setGroupReplyMode('main', 'all')
  assert.equal(data.getGroup('main').replyMode, 'all')
  data.setGroupAdmin('main', 'coder')
  assert.equal(data.getGroup('main').adminBot, 'coder')
  assert.throws(() => data.removeMember('main', 'coder'), /cannot remove the admin/)
  assert.equal(data.removeMember('main', 'chief'), true)

  assert.throws(() => data.createGroup({ name: 'nope', adminBot: 'nobody' }), /no such bot/)
  assert.throws(() => data.setGroupReplyMode('main', 'some'), /reply_mode/)
  assert.equal(data.updateBot('coder', { model: 'big-model' }).model, 'big-model')
  assert.equal(data.updateBot('coder', { model: null }).model, null)
})

test('the seed runs once only', async (t) => {
  const { file, remove } = await tempFile(t)
  const data = openData({ file })
  t.after(() => data.close())
  t.after(remove)

  assert.equal(seedTeam(data), true)
  assert.deepEqual(data.listBots().map((row) => row.name), ['chief', 'coder'])
  assert.equal(data.listBots().every((row) => row.model === null), true)
  assert.equal(data.getGroup('main').adminBot, 'chief')
  assert.deepEqual(data.listMembers('main').map((row) => row.bot), ['chief', 'coder'])

  assert.equal(seedTeam(data), false, 'a second seed writes nothing')
  assert.equal(data.listBots().length, 2)
  assert.equal(data.listGroups().length, 1)
})

test('a private note stays private, a shared note follows the group', async (t) => {
  const { file, remove } = await tempFile(t)
  const data = openData({ file })
  t.after(() => data.close())
  t.after(remove)

  data.createBot({ name: 'chief', instructions: 'plan' })
  data.createBot({ name: 'coder', instructions: 'build' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.addMember('main', 'coder')

  const secret = data.addMemory({ bot: 'chief', text: 'the key is under the mat' })
  assert.equal(secret.group, null)
  assert.equal(data.searchMemories({ bot: 'coder', group: 'main', query: 'key' }).length, 0)
  assert.equal(data.searchMemories({ bot: 'chief', group: 'main', query: 'key' }).length, 1)

  data.addMemory({ bot: 'chief', group: 'main', text: 'deadline is Friday' })
  assert.equal(data.searchMemories({ bot: 'coder', group: 'main', query: 'Friday' }).length, 1)
  assert.equal(data.searchMemories({ bot: 'coder', group: 'main', query: 'nothing' }).length, 0)
  // The bot wrote the shared note, so it sees it with no group at all.
  assert.equal(data.searchMemories({ bot: 'chief', group: null, query: 'Friday' }).length, 1)
  assert.throws(() => data.addMemory({ bot: 'chief', text: '   ' }), /non-empty/)
})

test('renaming a bot and a group follows every row that names them', async (t) => {
  const { file, remove } = await tempFile(t)
  const data = openData({ file })
  t.after(() => data.close())
  t.after(remove)

  data.createBot({ name: 'chief', instructions: 'plan' })
  data.createBot({ name: 'coder', instructions: 'build' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.addMember('main', 'coder')
  data.appendMessage('main', 'you:coder', 'hello', 't1')
  data.appendMessage('main', 'coder', 'hi', 't1')
  data.setSessionId('main', 'coder', 'wrun_test0000000009')
  data.addMemory({ bot: 'coder', group: 'main', text: 'a note' })

  const renamed = data.updateBot('coder', { name: 'builder' })
  assert.equal(renamed.name, 'builder')
  assert.equal(data.getBot('coder'), null)
  assert.deepEqual(data.listMembers('main').map((row) => row.bot), ['chief', 'builder'])
  assert.equal(data.getSessionId('main', 'builder'), 'wrun_test0000000009')
  assert.deepEqual(
    data.recentMessages('main', 10).map((row) => row.author),
    ['you:builder', 'builder'],
  )
  assert.equal(data.searchMemories({ bot: 'builder', group: 'main', query: 'note' }).length, 1)

  const group = data.updateGroup('main', { name: 'team', add: ['chief'], remove: ['builder'], adminBot: 'chief' })
  assert.equal(group.name, 'team')
  assert.equal(data.getGroup('main'), null)
  assert.equal(data.getGroup('team').adminBot, 'chief')
  assert.deepEqual(data.listMembers('team').map((row) => row.bot), ['chief'])
  assert.throws(() => data.updateGroup('team', { remove: ['chief'] }), /cannot remove the admin/)
  assert.throws(() => data.updateBot('builder', { name: 'chief' }), /already exists/)
  assert.equal(data.renameGroup('team', 'team').name, 'team', 'renaming to the same name changes nothing')
})
