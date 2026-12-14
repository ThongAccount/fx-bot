import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { createCompat } from '../src/dscompat.js'
import { deleteBotPlan, deleteGroupPlan } from '../src/manage.js'

/**
 * A bot that has its own direct chat can be deleted. The chat is a hidden
 * group `dm-<bot>` with the bot as admin; it used to block every delete.
 * Temp folders only, closed before removal, so this stays safe on Windows.
 */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-delete-dm-'))
  const data = openData({ file: join(dir, 'bot.db') })
  const run = async function* () {}
  const compat = createCompat({ data, run, workspaceDir: join(dir, 'workspace') })
  t.after(() => {
    compat.close()
    data.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { dir, data, compat, sessions: join(dir, 'sessions') }
}

/** Fill a `dm-<bot>` group with one row in every table a delete must clear. */
function fillDm(data, bot) {
  const dm = `dm-${bot}`
  data.createGroup({ name: dm, adminBot: bot })
  data.appendMessage(dm, `you:${bot}`, 'hello', 't1')
  data.appendMessage(dm, bot, 'hi there', 't1')
  data.addToolCall({ group: dm, bot, turnId: 't1', name: 'write_file', args: '{"path":"a.txt"}', ok: true })
  data.setSessionId(dm, bot, 'sess-dm')
  data.addMemory({ bot, group: dm, text: 'a shared note' })
  data.addGroupTask({ group: dm, taskId: 'task-1', text: 'a task' })
  data.startNewPart(dm)
  data.setPermission({ scope: 'group', group: dm, tool: 'write_file', effect: 'allow' })
  data.setPermission({ scope: 'bot', group: dm, bot, tool: 'remember', effect: 'deny' })
  const ask = data.createApproval({ group: dm, bot, turnId: 't1', name: 'write_file', args: '{"path":"a.txt"}' })
  data.decideApproval(ask.id, 'allowed')
  return ask
}

function assertDmGone(data, bot, ask) {
  const dm = `dm-${bot}`
  assert.equal(data.getGroup(dm), null)
  assert.deepEqual(data.listGroups().filter((g) => g.name === dm), [])
  assert.deepEqual(data.listMembers(dm), [])
  assert.deepEqual(data.groupsForBot(bot), [])
  assert.equal(data.getSessionId(dm, bot), null)
  assert.deepEqual(data.recentMessages(dm, 10), [])
  assert.deepEqual(data.toolCallsSince(dm, null), [])
  assert.deepEqual(data.groupTasks(dm), [])
  assert.deepEqual(data.permissionsForGroup(dm), [])
  assert.equal(data.getApproval(ask.id), null)
  assert.deepEqual(data.memoryChanges({ bot, group: dm }), [])
  assert.deepEqual(data.searchMemories({ bot, group: dm, query: 'shared' }), [])
}

test('delete-bot over the window removes the bot and its whole dm- chat', async (t) => {
  const { data, compat } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'coder', instructions: 'Build.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  const ask = fillDm(data, 'coder')

  const before = compat.revision()
  assert.equal(await compat.rpc('delete-bot', { id: 'coder' }), true)
  assert.equal(compat.revision(), before + 1)
  assert.equal(data.getBot('coder'), null)
  assertDmGone(data, 'coder', ask)
  // The real group the bot only belonged to is untouched.
  assert.equal(data.getGroup('main').adminBot, 'chief')

  // No stale part row survives: a fresh chat for a new bot of the same name
  // starts at part 0, not at the deleted chat's part.
  data.createBot({ name: 'coder', instructions: 'Build again.' })
  data.createGroup({ name: 'dm-coder', adminBot: 'coder' })
  assert.equal(data.currentPart('dm-coder'), 0)
})

test(':rmbot deletes a bot that has its own direct chat, and keeps session files', async (t) => {
  const { data, sessions } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'writer', instructions: 'Write.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  const ask = fillDm(data, 'writer')

  const plan = deleteBotPlan(data, 'writer', { sessions })
  assert.match(plan.line, /^delete bot writer\? /)
  assert.equal(plan.apply(), `deleted bot writer. Its session files stay under ${sessions}.`)
  assert.equal(data.getBot('writer'), null)
  assertDmGone(data, 'writer', ask)
  assert.equal(data.getGroup('main').adminBot, 'chief')
})

test(':rmbot still refuses a bot that is admin of a real group, and names only that group', async (t) => {
  const { data, sessions } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'coder', instructions: 'Build.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.addMember('main', 'coder')
  fillDm(data, 'chief')

  const plan = deleteBotPlan(data, 'chief', { sessions })
  assert.equal(plan.line, 'cannot delete chief: it is the admin of main. Set a new admin first.')
  assert.equal(plan.apply, null)
  assert.equal(data.getBot('chief').name, 'chief')
  assert.ok(data.getGroup('dm-chief'))
  assert.equal(data.getGroup('main').adminBot, 'chief')
})

test('a fresh home with only the dm- group: deleting the bot leaves zero groups, no crash', async (t) => {
  const { data, compat, sessions } = setup(t)
  data.createBot({ name: 'solo', instructions: 'Alone.' })
  const ask = fillDm(data, 'solo')
  assert.deepEqual(data.listGroups().map((g) => g.name), ['dm-solo'])

  // REPL path first on a second fresh bot shape is covered below; here the
  // window path: zero groups after is allowed on purpose (see deleteRoom).
  const before = compat.revision()
  assert.equal(await compat.rpc('delete-bot', { id: 'solo' }), true)
  assert.equal(compat.revision(), before + 1)
  assert.equal(data.getBot('solo'), null)
  assert.deepEqual(data.listGroups(), [])
  assertDmGone(data, 'solo', ask)
  const state = await compat.rpc('state', {})
  assert.deepEqual(state.bots, [])
  assert.deepEqual(state.rooms, [])
  assert.equal(state.mainBotId, null)
})

test('a fresh home with only the dm- group: :rmbot works and leaves zero groups', async (t) => {
  const { data, sessions } = setup(t)
  data.createBot({ name: 'solo', instructions: 'Alone.' })
  fillDm(data, 'solo')

  const plan = deleteBotPlan(data, 'solo', { sessions })
  assert.match(plan.line, /^delete bot solo\? /)
  assert.equal(plan.apply(), `deleted bot solo. Its session files stay under ${sessions}.`)
  assert.equal(data.getBot('solo'), null)
  assert.deepEqual(data.listGroups(), [])
})

test('delete-room on the only group works when that group is a dm- chat', async (t) => {
  const { data, compat } = setup(t)
  data.createBot({ name: 'solo', instructions: 'Alone.' })
  fillDm(data, 'solo')

  const before = compat.revision()
  assert.equal(await compat.rpc('delete-room', { id: 'dm-solo' }), true)
  assert.equal(compat.revision(), before + 1)
  assert.equal(data.getGroup('dm-solo'), null)
  assert.deepEqual(data.listGroups(), [])
  assert.equal(data.getBot('solo').name, 'solo')
})

test('delete-room still refuses the last real group', async (t) => {
  const { data, compat } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.createGroup({ name: 'dm-chief', adminBot: 'chief' })

  await assert.rejects(compat.rpc('delete-room', { id: 'main' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.match(error.message, /last group/)
    return true
  })
  assert.ok(data.getGroup('main'))
})

test(':rmgroup on a dm- group deletes it and leaves the bot', async (t) => {
  const { data } = setup(t)
  data.createBot({ name: 'solo', instructions: 'Alone.' })
  fillDm(data, 'solo')

  const plan = deleteGroupPlan(data, 'dm-solo')
  assert.match(plan.line, /^delete group dm-solo\? /)
  assert.match(plan.apply(), /^deleted group dm-solo /)
  assert.equal(data.getGroup('dm-solo'), null)
  assert.equal(data.getBot('solo').name, 'solo')
})
