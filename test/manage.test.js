import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import {
  addMember,
  deleteBotPlan,
  deleteGroupPlan,
  removeMember,
  setAdmin,
  setMainBot,
  pinMemoryNote,
  forgetMemoryNote,
  undoMemoryNote,
  setMode,
} from '../src/manage.js'

const rmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-manage-'))
  const data = openData({ file: join(dir, 'bot', 'bot.db') })
  // Close first, remove last: after hooks run in the order they are added,
  // and Windows cannot delete a folder while its database is open.
  t.after(() => data.close())
  t.after(() => rm(dir, rmOptions))

  data.createBot({ name: 'chief', instructions: 'Plan the work.' })
  data.createBot({ name: 'coder', instructions: 'Build the work.' })
  data.createBot({ name: 'writer', instructions: 'Write it down.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.addMember('main', 'coder')

  const sessions = join(dir, 'sessions')
  return { dir, data, sessions }
}

test(':add and :remove change the membership rows', async (t) => {
  const { data } = await setup(t)

  assert.equal(addMember(data, 'main', 'writer'), 'added writer to main (members=3)')
  assert.deepEqual(data.listMembers('main').map((row) => row.bot), ['chief', 'coder', 'writer'])
  assert.equal(addMember(data, 'main', 'writer'), 'writer is already in main (members=3)')

  assert.equal(removeMember(data, 'main', 'writer'), 'removed writer from main (members=2)')
  assert.deepEqual(data.listMembers('main').map((row) => row.bot), ['chief', 'coder'])
  assert.equal(removeMember(data, 'main', 'writer'), 'writer is not in main')

  assert.equal(addMember(data, 'nope', 'writer'), 'no such group "nope"')
  assert.equal(addMember(data, 'main', 'ghost'), 'no such bot "ghost"')
  assert.equal(removeMember(data, 'nope', 'writer'), 'no such group "nope"')
})

test(':remove refuses the last member and the admin', async (t) => {
  const { data } = await setup(t)
  data.createGroup({ name: 'solo', adminBot: 'chief' })
  data.createGroup({ name: 'pair', adminBot: 'chief' })
  data.addMember('pair', 'coder')

  assert.equal(removeMember(data, 'solo', 'chief'), 'cannot remove chief: solo would have no members')
  assert.deepEqual(data.listMembers('solo').map((row) => row.bot), ['chief'])

  assert.equal(
    removeMember(data, 'pair', 'chief'),
    'cannot remove chief: it is the admin of pair. Set a new admin first.',
  )
  assert.deepEqual(data.listMembers('pair').map((row) => row.bot), ['chief', 'coder'])
})

test(':admin sets a new admin, and only then does :remove take the old one', async (t) => {
  const { data } = await setup(t)

  assert.equal(
    setAdmin(data, 'main', 'writer'),
    'cannot make writer admin: it is not in main. Add it with :add main writer',
  )
  assert.equal(setAdmin(data, 'main', 'chief'), 'chief is already the admin of main')

  assert.equal(setAdmin(data, 'main', 'coder'), 'admin of main is now coder')
  assert.equal(data.getGroup('main').adminBot, 'coder')
  assert.equal(removeMember(data, 'main', 'chief'), 'removed chief from main (members=1)')
  assert.deepEqual(data.listMembers('main').map((row) => row.bot), ['coder'])

  assert.equal(removeMember(data, 'main', 'coder'), 'cannot remove coder: main would have no members')
  assert.equal(setAdmin(data, 'nope', 'coder'), 'no such group "nope"')
  assert.equal(setAdmin(data, 'main', 'ghost'), 'no such bot "ghost"')
})

test(':mode changes the reply mode', async (t) => {
  const { data } = await setup(t)

  assert.equal(setMode(data, 'main', 'all'), 'main now answers in all mode')
  assert.equal(data.getGroup('main').replyMode, 'all')
  assert.equal(setMode(data, 'main', 'all'), 'main already answers in all mode')
  assert.equal(setMode(data, 'main', 'admin'), 'main now answers in admin mode')
  assert.equal(data.getGroup('main').replyMode, 'admin')

  assert.equal(setMode(data, 'main', 'chain'), 'main now answers in chain mode')
  assert.equal(data.getGroup('main').replyMode, 'chain', 'chain is stored as chain')

  assert.equal(setMode(data, 'main', 'some'), 'mode must be admin, all or chain')
  assert.equal(setMode(data, 'nope', 'all'), 'no such group "nope"')
})

test(':rmgroup deletes the group after yes, and does nothing without it', async (t) => {
  const { data } = await setup(t)
  // A second real group stays, so the last-group guard lets this delete pass.
  data.createGroup({ name: 'lab', adminBot: 'chief' })
  data.appendMessage('main', 'chief', 'first')
  data.appendMessage('main', 'coder', 'second')
  data.setSessionId('main', 'chief', 'wrun_test0000000001')
  data.addMemory({ bot: 'chief', group: 'main', text: 'deadline is Friday' })

  const plan = deleteGroupPlan(data, 'main')
  assert.equal(
    plan.line,
    'delete group main? members=2 sessions=1 messages=2 notes=1. Type yes.',
  )

  // No yes: the group and everything in it stays.
  assert.equal(data.getGroup('main').adminBot, 'chief')
  assert.equal(data.recentMessages('main', 10).length, 2)

  assert.equal(plan.apply(), 'deleted group main (members=2 sessions=1 messages=2 notes=1).')
  assert.equal(data.getGroup('main'), null)
  assert.deepEqual(data.listMembers('main'), [])
  assert.deepEqual(data.groupsForBot('chief'), ['lab'])
  assert.equal(data.getSessionId('main', 'chief'), null)
  assert.equal(data.recentMessages('main', 10).length, 0)
  assert.equal(data.searchMemories({ bot: 'chief', group: 'main', query: 'Friday' }).length, 0)

  const missing = deleteGroupPlan(data, 'main')
  assert.equal(missing.line, 'no such group "main"')
  assert.equal(missing.apply, null)
})

test(':rmbot deletes the bot after yes, and keeps its session files', async (t) => {
  const { data, sessions } = await setup(t)
  data.addMember('main', 'writer')
  data.setSessionId('main', 'writer', 'wrun_test0000000002')
  data.addMemory({ bot: 'writer', text: 'a private note' })

  const plan = deleteBotPlan(data, 'writer', { sessions })
  assert.equal(plan.line, 'delete bot writer? groups=1 sessions=1 notes=1. Type yes.')

  // No yes: the bot is still there with its rows.
  assert.equal(data.getBot('writer').name, 'writer')
  assert.equal(data.isMember('main', 'writer'), true)

  assert.equal(plan.apply(), `deleted bot writer. Its session files stay under ${sessions}.`)
  assert.equal(data.getBot('writer'), null)
  assert.equal(data.isMember('main', 'writer'), false)
  assert.equal(data.getSessionId('main', 'writer'), null)
  assert.equal(data.searchMemories({ bot: 'writer' }).length, 0)

  const missing = deleteBotPlan(data, 'writer', { sessions })
  assert.equal(missing.line, 'no such bot "writer"')
  assert.equal(missing.apply, null)
})

test(':rmbot refuses a bot that leads a group', async (t) => {
  const { data, sessions } = await setup(t)

  const plan = deleteBotPlan(data, 'chief', { sessions })
  assert.equal(plan.line, 'cannot delete chief: it is the admin of main. Set a new admin first.')
  assert.equal(plan.apply, null)
  assert.equal(data.getBot('chief').name, 'chief')
})

test('setMainBot makes a bot the main bot and refuses a missing or already-main bot', async (t) => {
  const { data } = await setup(t)
  data.setBotMain('chief', true)
  assert.equal(setMainBot(data, 'ghost'), 'no such bot "ghost"')
  assert.equal(setMainBot(data, 'chief'), 'chief is already the main bot')
  assert.equal(setMainBot(data, 'coder'), 'coder is now the main bot')
  assert.equal(data.getBot('coder').main, true)
  assert.equal(data.getBot('chief').main, false)
})

test(':pin, :forget and :undo act on a bot note by its text', async (t) => {
  const { data } = await setup(t)
  data.addMemory({ bot: 'chief', text: 'Christmas is coming' })
  data.addMemory({ bot: 'chief', text: 'fx-bot is testing' })
  assert.equal(pinMemoryNote(data, 'ghost', 'Christmas is coming'), 'no such bot "ghost"')
  assert.equal(pinMemoryNote(data, 'chief', 'no such note'), 'no such note "no such note" for chief')
  assert.match(pinMemoryNote(data, 'chief', 'Christmas is coming'), /pinned/)
  assert.equal(data.memoryNotes({ bot: 'chief' }).find((note) => note.text === 'Christmas is coming').pinned, true)
  assert.match(forgetMemoryNote(data, 'chief', 'fx-bot is testing'), /forgot/)
  assert.equal(data.memoryNotes({ bot: 'chief' }).some((note) => note.text === 'fx-bot is testing'), false)
  assert.match(undoMemoryNote(data, 'chief'), /undid/)
  assert.equal(data.memoryNotes({ bot: 'chief' }).some((note) => note.text === 'fx-bot is testing'), true)
  assert.match(undoMemoryNote(data, 'ghost'), /no such bot/)
})
