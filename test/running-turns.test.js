import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RUNNING_TURN_STALE_MS, openData } from '../src/data.js'
import { createCompat } from '../src/dscompat.js'
import { deleteBotPlan, deleteGroupPlan } from '../src/manage.js'

/**
 * Running turns are rows in the store, so a turn running in the window
 * refuses a REPL delete and the other way round. The row is written when
 * a turn starts and removed when it ends, fails or is stopped. A row a
 * dead process left behind goes stale and never blocks a delete.
 *
 * Temp folders only, closed before removal (Windows-safe).
 */
function setup(t, { gating = true, failBots = new Set() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-running-turns-'))
  const data = openData({ file: join(dir, 'bot.db') })
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'coder', instructions: 'Build.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.addMember('main', 'coder')
  // A second real group, so the last-group rule never masks a running-turn refusal.
  data.createGroup({ name: 'lab', adminBot: 'chief' })
  data.createGroup({ name: 'dm-coder', adminBot: 'coder' })

  const gates = new Map()
  const gateFor = (bot) => {
    if (!gates.has(bot)) {
      let open
      const promise = new Promise((resolve) => { open = resolve })
      gates.set(bot, { promise, open })
    }
    return gates.get(bot)
  }
  const run = async function* ({ group, bots, message, turnId, onProgress, signal, stopBot }) {
    for (const bot of bots) {
      if (stopBot?.(bot) || signal?.aborted) {
        onProgress?.({ group, bot, turnId, phase: 'error', tool: null })
        yield { bot, text: '', error: 'stopped', stopped: true }
        continue
      }
      onProgress?.({ group, bot, turnId, phase: 'thinking', tool: null })
      if (gating) {
        await Promise.race([
          gateFor(bot).promise,
          new Promise((resolve) => {
            if (signal?.aborted) resolve()
            else signal?.addEventListener?.('abort', resolve, { once: true })
          }),
        ])
      }
      if (stopBot?.(bot) || signal?.aborted) {
        onProgress?.({ group, bot, turnId, phase: 'error', tool: null })
        yield { bot, text: '', error: 'stopped', stopped: true }
        continue
      }
      if (failBots.has(bot)) {
        onProgress?.({ group, bot, turnId, phase: 'error', tool: null })
        yield { bot, text: '', error: 'boom' }
        continue
      }
      data.appendMessage(group, bot, `reply from ${bot}`, turnId)
      yield { bot, text: `reply from ${bot}` }
    }
  }
  const compat = createCompat({ data, run, workspaceDir: join(dir, 'workspace') })
  t.after(() => {
    for (const gate of gates.values()) gate.open()
    compat.close()
    data.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { dir, data, compat, gateFor, sessions: join(dir, 'sessions') }
}

async function tick(attempts = 50) {
  for (let i = 0; i < attempts; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

test('a repl delete is refused by a running-turn row no process holds in memory', async (t) => {
  const { data, sessions } = setup(t)
  // No turn is running in this process: only the store row says so, as a
  // row written by the web process would.
  data.startRunningTurn({ group: 'main', bot: 'coder', turnId: 't-window' })

  const bot = deleteBotPlan(data, 'coder', { sessions })
  assert.equal(
    bot.line,
    'cannot delete coder while its turn is running in main. Stop the turn first or wait for it to finish.',
  )
  assert.equal(bot.apply, null)
  assert.ok(data.getBot('coder'))
  assert.ok(data.getGroup('dm-coder'))

  const group = deleteGroupPlan(data, 'main')
  assert.equal(
    group.line,
    'cannot delete main while a turn is running in it. Stop the turn first or wait for it to finish.',
  )
  assert.equal(group.apply, null)
  assert.ok(data.getGroup('main'))

  assert.equal(data.endRunningTurn({ group: 'main', bot: 'coder', turnId: 't-window' }), true)
  assert.match(deleteBotPlan(data, 'coder', { sessions }).line, /^delete bot coder\? /)
})

test('the window turn writes a row, and both deletes refuse it', async (t) => {
  const { data, compat, sessions } = setup(t)
  await compat.rpc('send', { sessionId: 'room:main', text: 'hi' })
  await tick()

  const rows = data.runningTurns()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].group, 'main')
  assert.equal(rows[0].bot, 'chief')
  assert.ok(rows[0].turnId)

  // The window endpoint and the REPL plan refuse with the same sentence.
  // `coder` also runs in this group, as a member, so no admin rule masks it.
  const plan = deleteBotPlan(data, 'coder', { sessions })
  assert.equal(plan.apply, null)
  assert.match(plan.line, /^cannot delete coder while its turn is running in main\./)
  await assert.rejects(compat.rpc('delete-bot', { id: 'coder' }), (error) => {
    assert.equal(error.message, plan.line)
    return true
  })
  assert.ok(data.getBot('coder'))
})

test('the row is removed when the turn ends', async (t) => {
  const { data, compat, gateFor } = setup(t)
  await compat.rpc('send', { sessionId: 'room:main', text: 'hi' })
  await tick()
  assert.equal(data.runningTurns().length, 1)

  gateFor('chief').open()
  await compat.waitIdle()
  assert.deepEqual(data.runningTurns(), [])
})

test('the row is removed when the turn fails', async (t) => {
  const { data, compat } = setup(t, { gating: false, failBots: new Set(['chief']) })
  await compat.rpc('send', { sessionId: 'room:main', text: 'hi' })
  await compat.waitIdle()
  assert.deepEqual(data.runningTurns(), [])
})

test('the row is removed when the turn is stopped', async (t) => {
  const { data, compat } = setup(t)
  await compat.rpc('send', { sessionId: 'room:main', text: 'hi' })
  await tick()
  assert.equal(data.runningTurns().length, 1)

  await compat.rpc('stop-chat', { botId: 'chief' })
  assert.deepEqual(data.runningTurns(), [])
  await compat.waitIdle()
  assert.deepEqual(data.runningTurns(), [])
})

test('a stale row does not block a delete', async (t) => {
  const { data, sessions } = setup(t)
  const old = new Date(Date.now() - RUNNING_TURN_STALE_MS - 60_000).toISOString()
  data.startRunningTurn({ group: 'main', bot: 'coder', turnId: 't-stale', at: old })

  // The read prunes the row, so the plan sees no running turn.
  const plan = deleteBotPlan(data, 'coder', { sessions })
  assert.match(plan.line, /^delete bot coder\? /)
  assert.deepEqual(data.runningTurns(), [])
})

test('a fresh row still blocks, and a touched row is not stale', async (t) => {
  const { data, sessions } = setup(t)
  const started = new Date(Date.now() - RUNNING_TURN_STALE_MS - 60_000)
  data.startRunningTurn({ group: 'main', bot: 'coder', turnId: 't-quiet', at: started.toISOString() })
  // The owner touched the row just now (a long, quiet turn does this).
  assert.equal(data.touchRunningTurn({ group: 'main', bot: 'coder', turnId: 't-quiet' }), true)

  const plan = deleteBotPlan(data, 'coder', { sessions })
  assert.match(plan.line, /^cannot delete coder while its turn is running in main\./)
})

test('clearing running turns at start-up drops every row', async (t) => {
  const { data } = setup(t)
  data.startRunningTurn({ group: 'main', bot: 'coder', turnId: 't1' })
  data.startRunningTurn({ group: 'main', bot: 'chief', turnId: 't1' })
  assert.equal(data.runningTurns().length, 2)
  data.clearRunningTurns()
  assert.deepEqual(data.runningTurns(), [])
})

test('running turns survive in a second store on the same file, as in another process', async (t) => {
  const { dir, data, sessions } = setup(t)
  data.startRunningTurn({ group: 'main', bot: 'coder', turnId: 't-other' })
  const other = openData({ file: join(dir, 'bot.db') })
  t.after(() => other.close())

  const plan = deleteBotPlan(other, 'coder', { sessions })
  assert.match(plan.line, /^cannot delete coder while its turn is running in main\./)
  assert.equal(other.endRunningTurn({ group: 'main', bot: 'coder', turnId: 't-other' }), true)
  assert.deepEqual(data.runningTurns(), [])
})
