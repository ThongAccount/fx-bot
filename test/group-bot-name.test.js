import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { createCompat } from '../src/dscompat.js'
import { makeTools } from '../src/tools.js'

/**
 * A bot and a group must never share one name. The window gives a bot and a
 * group the same id when the names match, so the group cannot be opened.
 * Temp folders only, closed before removal, so this stays safe on Windows.
 */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-group-bot-name-'))
  const data = openData({ file: join(dir, 'bot.db') })
  const run = async function* () {}
  const compat = createCompat({ data, run, workspaceDir: join(dir, 'workspace') })
  t.after(() => {
    compat.close()
    data.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { data, compat }
}

test('an empty group name derives a name that is not a bot name, and both open', async (t) => {
  const { data, compat } = setup(t)
  data.createBot({ name: 'temp', instructions: 'Try things out.' })

  const room = await compat.rpc('create-room', { members: ['temp'], admin: 'temp' })
  assert.equal(room.id, 'room:temp-group')
  assert.notEqual(room.id, 'temp')
  assert.equal(room.sessionId, 'room:temp-group')
  assert.ok(data.getGroup('temp-group'))
  assert.ok(data.getBot('temp'))

  const state = await compat.rpc('state', {})
  assert.deepEqual(state.bots.map((bot) => bot.id), ['bot:temp'])
  assert.deepEqual(state.rooms.map((entry) => entry.id), ['room:temp-group'])

  const again = await compat.rpc('create-room', { members: ['temp'], admin: 'temp' })
  assert.equal(again.id, 'room:temp-group-2')
})

test('a typed group name equal to a bot name is refused, with no group row', async (t) => {
  const { data, compat } = setup(t)
  data.createBot({ name: 'temp', instructions: 'Try things out.' })
  data.createBot({ name: 'chief', instructions: 'Plan.' })

  await assert.rejects(compat.rpc('create-room', { name: 'temp', members: ['chief'], admin: 'chief' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.equal(error.message, 'cannot create group "temp": a bot is already named temp')
    return true
  })
  assert.equal(data.getGroup('temp'), null)
  assert.deepEqual(data.listGroups(), [])

  assert.throws(
    () => data.createGroup({ name: 'temp', adminBot: 'chief' }),
    /cannot create group "temp": a bot is already named temp/,
  )
  assert.equal(data.getGroup('temp'), null)
})

test('a typed bot name equal to a group name is refused, with no bot row', async (t) => {
  const { data, compat } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createGroup({ name: 'lab', adminBot: 'chief' })

  assert.throws(
    () => data.createBot({ name: 'lab', instructions: 'New.' }),
    /cannot create bot "lab": a group is already named lab/,
  )
  assert.equal(data.getBot('lab'), null)

  await assert.rejects(compat.rpc('create-bot', { name: 'lab' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.match(error.message, /a group is already named lab/)
    return true
  })
  assert.equal(data.getBot('lab'), null)
})

test('bot and group renames refuse the other name', async (t) => {
  const { data, compat } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'coder', instructions: 'Build.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })

  assert.throws(
    () => data.renameGroup('main', 'coder'),
    /cannot rename group "main" to "coder": a bot is already named coder/,
  )
  assert.ok(data.getGroup('main'))
  assert.equal(data.getGroup('coder'), null)

  assert.throws(
    () => data.updateBot('coder', { name: 'main' }),
    /cannot rename bot "coder" to "main": a group is already named main/,
  )
  assert.ok(data.getBot('coder'))
  assert.equal(data.getBot('main'), null)

  await assert.rejects(compat.rpc('update-room', { id: 'main', name: 'coder' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.match(error.message, /a bot is already named coder/)
    return true
  })
  assert.ok(data.getGroup('main'))

  await assert.rejects(compat.rpc('update-bot', { id: 'coder', name: 'main' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.match(error.message, /a group is already named main/)
    return true
  })
  assert.ok(data.getBot('coder'))
})

test('a derived name that matches an existing group still gets the counter suffix', async (t) => {
  const { data, compat } = setup(t)
  data.createBot({ name: 'scout', instructions: 'Look around.' })
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createGroup({ name: 'scout-group', adminBot: 'chief' })

  const room = await compat.rpc('create-room', { members: ['scout'], admin: 'scout' })
  assert.equal(room.id, 'room:scout-group-2')
  assert.ok(data.getGroup('scout-group-2'))
})

test('a bot may still have its own dm- chat, hidden from the rooms', async (t) => {
  const { data } = setup(t)
  data.createBot({ name: 'solo', instructions: 'Alone.' })
  data.createGroup({ name: 'dm-solo', adminBot: 'solo' })
  assert.ok(data.getBot('solo'))
  assert.ok(data.getGroup('dm-solo'))
})

test('bot tools refuse a bot or group name that the other side has', async (t) => {
  const { data } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  const context = { context: { bot: 'chief', group: 'main', turnId: 't1' } }
  const tools = makeTools({ data, workDir: join(tmpdir(), 'fx-group-bot-name-tools'), askApproval: async () => true })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))

  const badGroup = JSON.parse(await byName.get('manage_group').execute({ action: 'create', group: 'chief', bot: 'chief' }, context))
  assert.equal(badGroup.ok, false)
  assert.match(badGroup.error, /a bot is already named chief/)
  assert.equal(data.getGroup('chief'), null)

  const badBot = JSON.parse(await byName.get('manage_bot').execute({ action: 'create', name: 'main', instructions: 'No.' }, context))
  assert.equal(badBot.ok, false)
  assert.match(badBot.error, /a group is already named main/)
  assert.equal(data.getBot('main'), null)
})

test(':dupbot picks a copy name that no group has', async (t) => {
  const { data } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'coder', instructions: 'Build.' })
  data.createGroup({ name: 'coder-copy', adminBot: 'chief' })

  const copy = data.duplicateBot('coder')
  assert.equal(copy.name, 'coder-copy-2')
  assert.equal(data.getGroup('coder-copy').adminBot, 'chief')
  assert.ok(data.getBot('coder-copy-2'))
})
