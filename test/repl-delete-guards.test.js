import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { createCompat } from '../src/dscompat.js'
import { deleteBotPlan, deleteGroupPlan } from '../src/manage.js'

/**
 * The REPL delete plans share the window's delete guards: `:rmgroup` must
 * not delete the last real group, and `:rmbot` must not delete a bot while
 * its turn runs or while an approval waits for it. One check in
 * src/delete-guards.js carries the sentences for both paths.
 *
 * A running turn is a row in the store (src/data.js): the process that
 * runs the turn writes it, and both front ends read it through the shared
 * guards. Approval rows are read from the store the same way. Temp
 * folders only, closed before removal (Windows-safe).
 */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-repl-delete-'))
  const data = openData({ file: join(dir, 'bot.db') })
  const run = async function* () {}
  const compat = createCompat({ data, run, workspaceDir: join(dir, 'workspace') })
  t.after(() => {
    compat.close()
    data.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { data, compat, sessions: join(dir, 'sessions') }
}

test(':rmgroup refuses the last real group and keeps it', async (t) => {
  const { data } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'temp-2', instructions: 'Try things out.' })
  data.createGroup({ name: 'dm-chief', adminBot: 'chief' })
  data.createGroup({ name: 'dm-temp-2', adminBot: 'temp-2' })
  data.createGroup({ name: 'main', adminBot: 'chief' })

  const plan = deleteGroupPlan(data, 'main')
  assert.equal(plan.line, 'cannot delete the last group')
  assert.equal(plan.apply, null)
  assert.ok(data.getGroup('main'))
})

test(':rmgroup still deletes a dm- group when it is the only group', async (t) => {
  const { data } = setup(t)
  data.createBot({ name: 'solo', instructions: 'Alone.' })
  data.createGroup({ name: 'dm-solo', adminBot: 'solo' })

  const plan = deleteGroupPlan(data, 'dm-solo')
  assert.match(plan.line, /^delete group dm-solo\? /)
  assert.match(plan.apply(), /^deleted group dm-solo /)
  assert.equal(data.getGroup('dm-solo'), null)
  assert.ok(data.getBot('solo'))
})

test(':rmgroup deletes a real group when another real group stays', async (t) => {
  const { data } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.createGroup({ name: 'lab', adminBot: 'chief' })

  const plan = deleteGroupPlan(data, 'main')
  assert.match(plan.line, /^delete group main\? members=/)
  assert.match(plan.apply(), /^deleted group main /)
  assert.equal(data.getGroup('main'), null)
  assert.ok(data.getGroup('lab'))
})

test(':rmbot refuses while the bot turn runs, and keeps the bot', async (t) => {
  const { data, sessions } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'coder', instructions: 'Build.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.addMember('main', 'coder')
  data.createGroup({ name: 'dm-coder', adminBot: 'coder' })

  data.startRunningTurn({ group: 'main', bot: 'coder', turnId: 't-live' })
  const running = deleteBotPlan(data, 'coder', { sessions })
  assert.equal(
    running.line,
    'cannot delete coder while its turn is running in main. Stop the turn first or wait for it to finish.',
  )
  assert.equal(running.apply, null)
  assert.ok(data.getBot('coder'))
  assert.ok(data.getGroup('dm-coder'))

  // Once the turn ends, the same plan lets the delete through.
  assert.equal(data.endRunningTurn({ group: 'main', bot: 'coder', turnId: 't-live' }), true)
  const idle = deleteBotPlan(data, 'coder', { sessions })
  assert.match(idle.line, /^delete bot coder\? /)
})

test(':rmbot refuses while an approval waits for the bot', async (t) => {
  const { data, sessions } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'coder', instructions: 'Build.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.addMember('main', 'coder')
  data.createApproval({
    group: 'main', bot: 'coder', turnId: 't1', name: 'write_file', args: '{"path":"a.txt"}',
  })

  const plan = deleteBotPlan(data, 'coder', { sessions })
  assert.equal(
    plan.line,
    'cannot delete coder while an approval is waiting for your answer. Allow or reject it first.',
  )
  assert.equal(plan.apply, null)
  assert.ok(data.getBot('coder'))
  assert.equal(data.pendingApprovals().length, 1)
})

test(':rmbot still deletes a bot that is idle, with no waiting approval', async (t) => {
  const { data, sessions } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'coder', instructions: 'Build.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.addMember('main', 'coder')
  data.createGroup({ name: 'dm-coder', adminBot: 'coder' })
  // A decided approval for the bot does not block.
  const ask = data.createApproval({
    group: 'main', bot: 'coder', turnId: 't1', name: 'write_file', args: '{"path":"a.txt"}',
  })
  data.decideApproval(ask.id, 'allowed')

  const plan = deleteBotPlan(data, 'coder', { sessions })
  assert.match(plan.line, /^delete bot coder\? /)
  assert.equal(plan.apply(), `deleted bot coder. Its session files stay under ${sessions}.`)
  assert.equal(data.getBot('coder'), null)
  assert.equal(data.getGroup('dm-coder'), null)
})

test('the window path refuses with the same sentences', async (t) => {
  const { data, compat } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.createGroup({ name: 'dm-chief', adminBot: 'chief' })

  await assert.rejects(compat.rpc('delete-room', { id: 'main' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.equal(error.message, 'cannot delete the last group')
    return true
  })
  assert.ok(data.getGroup('main'))
})

test(':rmgroup refuses while a turn runs in the group', async (t) => {
  const { data } = setup(t)
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.createGroup({ name: 'lab', adminBot: 'chief' })

  data.startRunningTurn({ group: 'main', bot: 'chief', turnId: 't-live' })
  const plan = deleteGroupPlan(data, 'main')
  assert.equal(
    plan.line,
    'cannot delete main while a turn is running in it. Stop the turn first or wait for it to finish.',
  )
  assert.equal(plan.apply, null)
  assert.ok(data.getGroup('main'))
})
