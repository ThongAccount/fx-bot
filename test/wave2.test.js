import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { createCompat } from '../src/dscompat.js'

/**
 * Wave-2 endpoints: file-text, room-progress, earlier, group-rows,
 * task-note, task-cancel, usage, run-stats, schedules, schedule-*,
 * memory-view, memory-ask. Gated run like wave 1; no model.
 */
function setup(t, { gating = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-wave2-'))
  const work = join(dir, 'workspace')
  mkdirSync(work, { recursive: true })
  writeFileSync(join(work, 'note.txt'), 'hello workspace\n')
  const data = openData({ file: join(dir, 'bot.db') })
  data.createBot({ name: 'chief', instructions: 'You are chief.', model: null })
  data.createBot({ name: 'coder', instructions: 'You are coder.', model: 'test-model' })
  data.createGroup({ name: 'main', adminBot: 'chief', replyMode: 'all' })
  data.addMember('main', 'coder')
  data.addMemory({ bot: 'coder', text: 'deploy key is in the vault' })
  data.addMemory({ bot: 'coder', group: 'main', text: 'standup is at nine' })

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
      const text = `reply from ${bot}`
      data.appendMessage(group, bot, text, turnId)
      yield { bot, text }
    }
  }
  const compat = createCompat({ data, run, workspaceDir: work })

  t.after(() => {
    for (const gate of gates.values()) gate.open()
    compat.close()
    data.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { dir, work, data, compat, gateFor }
}

async function tick(attempts = 50) {
  for (let i = 0; i < attempts; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

test('file-text reads a workspace file', async (t) => {
  const { compat } = setup(t)
  const result = await compat.rpc('file-text', { file: 'note.txt' })
  assert.equal(result.text, 'hello workspace\n')
  assert.equal(result.whole, true)
  assert.equal(result.file, 'note.txt')
})

test('file-text refuses a path outside the workspace', async (t) => {
  const { compat } = setup(t)
  await assert.rejects(compat.rpc('file-text', { file: '../bot.db' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    return true
  })
})

test('file-text returns undefined for a missing file', async (t) => {
  const { compat } = setup(t)
  assert.equal(await compat.rpc('file-text', { file: 'missing.txt' }), undefined)
})

test('room-progress lists the running bots and the current one', async (t) => {
  const { compat, gateFor } = setup(t)
  await compat.rpc('send', { sessionId: 'room:main', text: 'work please' })
  await tick()
  const progress = await compat.rpc('room-progress', { roomId: 'room:main' })
  assert.equal(progress.length, 1)
  assert.deepEqual(progress[0].speaking, ['chief'])
  assert.equal(progress[0].current, 'chief')
  assert.deepEqual(progress[0].next, ['chief', 'coder'])
  gateFor('chief').open()
  await tick()
  gateFor('coder').open()
  await tick()
})

test('room-progress is empty when no turn runs', async (t) => {
  const { compat } = setup(t)
  assert.deepEqual(await compat.rpc('room-progress', { roomId: 'room:main' }), [])
  assert.deepEqual(await compat.rpc('room-progress', { roomId: 'room:gone' }), [])
})

test('earlier pages older rows by cursor', async (t) => {
  const { data, compat } = setup(t, { gating: false })
  for (let i = 1; i <= 3; i += 1) data.appendMessage('main', 'chief', `line ${i}`, `t${i}`)
  const first = await compat.rpc('earlier', { sessionId: 'room:main', cursor: null })
  assert.equal(first.items.length, 3)
  assert.equal(first.cursor, null)
  assert.equal(first.partIndex, 0)
  const oldest = first.items[0]
  const second = await compat.rpc('earlier', { sessionId: 'room:main', cursor: { part: 0, beforeSeq: oldest.seq, first: oldest.seq } })
  assert.deepEqual(second.items, [])
})

test('earlier for a bot chat uses bot items', async (t) => {
  const { data, compat } = setup(t)
  data.createGroup({ name: 'dm-coder', adminBot: 'coder' })
  data.appendMessage('dm-coder', 'coder', 'hi there', 't1')
  const page = await compat.rpc('earlier', { sessionId: 'dm:coder', cursor: null })
  assert.equal(page.items[0].kind, 'bot')
  assert.equal(page.items[0].botId, 'bot:coder')
})

test('earlier refuses an unknown session', async (t) => {
  const { compat } = setup(t)
  await assert.rejects(compat.rpc('earlier', { sessionId: 'room:gone', cursor: null }), (error) => error.code === 'bot/not-found')
})

test('group-rows reads a relay range from the message rows', async (t) => {
  const { data, compat } = setup(t)
  data.appendMessage('main', 'you:chief', 'question', 't1')
  const a = data.appendMessage('main', 'chief', 'answer one', 't1')
  data.appendMessage('main', 'coder', 'answer two', 't1')
  const result = await compat.rpc('group-rows', { roomId: 'room:main', from: a.id ?? 1 })
  assert.equal(result.open, false)
  assert.ok(result.rows.length >= 1)
  assert.equal(result.rows[0].text, 'answer one')
})

test('group-rows refuses a bad from value', async (t) => {
  const { compat } = setup(t)
  await assert.rejects(compat.rpc('group-rows', { roomId: 'room:main', from: 'x' }), (error) => error.code === 'bot/invalid')
})

test('task-note stores a note and bumps the revision', async (t) => {
  const { data, compat } = setup(t)
  const before = compat.revision()
  const result = await compat.rpc('task-note', { roomId: 'main', id: 'task-1', text: 'please hurry' })
  assert.equal(result, true)
  assert.equal(compat.revision(), before + 1)
  const rows = data.groupTasks('main')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, 'please hurry')
  assert.equal(rows[0].state, 'open')
})

test('task-note refuses an unknown group', async (t) => {
  const { compat } = setup(t)
  await assert.rejects(compat.rpc('task-note', { roomId: 'gone', id: 'task-1', text: 'hi' }), (error) => error.code === 'bot/not-found')
})

test('task-cancel sets the note state and bumps the revision', async (t) => {
  const { data, compat } = setup(t)
  await compat.rpc('task-note', { roomId: 'main', id: 'task-2', text: 'note' })
  const before = compat.revision()
  assert.equal(await compat.rpc('task-cancel', { roomId: 'main', id: 'task-2' }), true)
  assert.equal(compat.revision(), before + 1)
  assert.equal(data.groupTasks('main')[0].state, 'cancelled')
})

test('usage returns real counts and only real token rows', async (t) => {
  const { data, compat } = setup(t)
  data.appendMessage('main', 'chief', 'hello', 't1')
  data.addToolCall({ group: 'main', bot: 'chief', turnId: 't1', name: 'read_file', args: '{}', ok: true })
  const empty = await compat.rpc('usage', {})
  assert.equal(empty.counts.messages, 1)
  assert.equal(empty.counts.toolCalls, 1)
  assert.equal(empty.counts.bots.chief.toolCalls, 1)
  assert.equal(empty.counts.groups.main.messages, 1)
  assert.ok(empty.counts.since)
  assert.equal(empty.scanning, false)
  assert.equal(empty.rows.length, 0)
  assert.equal(empty.hasRecords, false)
  data.recordUsage({ bot: 'chief', group: 'main', model: 'deepseek-chat', usage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 30, cacheWriteTokens: 10 } })
  const view = await compat.rpc('usage', {})
  assert.equal(view.hasRecords, true)
  assert.equal(view.rows.length, 1)
  assert.equal(view.rows[0][4], 100)
  assert.equal(view.rows[0][5], 30)
  assert.equal(view.rows[0][6], 10)
  assert.equal(view.rows[0][7], 40)
  assert.equal(view.rows[0][8], 1)
})

test('run-stats returns the bot turn count and null token fields', async (t) => {
  const { data, compat } = setup(t)
  data.appendMessage('main', 'chief', 'hello', 't1')
  const result = await compat.rpc('run-stats', { botId: 'chief' })
  assert.equal(result.sessionStats.turns, 1)
  assert.equal(result.tokenUsage, null)
  assert.equal(result.contextPressure, null)
})

test('run-stats refuses an unknown bot', async (t) => {
  const { compat } = setup(t)
  await assert.rejects(compat.rpc('run-stats', { botId: 'gone' }), (error) => error.code === 'bot/not-found')
})

test('schedule-create stores a row and schedules lists it', async (t) => {
  const { compat } = setup(t)
  const before = compat.revision()
  const view = await compat.rpc('schedule-create', { target: 'coder', title: 'Brief', prompt: 'Write the brief', when: { kind: 'daily', time: '09:00', timeZone: 'UTC' } })
  assert.ok(compat.revision() > before)
  assert.equal(view.tasks.length, 1)
  assert.equal(view.tasks[0].botId, 'bot:coder')
  assert.equal(view.tasks[0].kind, 'daily')
  assert.equal(view.tasks[0].status, 'active')
  assert.equal(view.tasks[0].prompt, 'Write the brief')
  const listed = await compat.rpc('schedules', {})
  assert.equal(listed.tasks.length, 1)
})

test('schedule-create refuses a bad target', async (t) => {
  const { compat } = setup(t)
  await assert.rejects(compat.rpc('schedule-create', { target: 'gone', title: 'X', prompt: 'p', when: { kind: 'daily', time: '09:00' } }), (error) => error.code === 'bot/not-found')
})

test('schedule-pause and schedule-delete change the stored rows', async (t) => {
  const { data, compat } = setup(t)
  await compat.rpc('schedule-create', { target: 'main', title: 'Room task', prompt: 'ping', when: { kind: 'every', minutes: 30 } })
  const rows = data.listSchedules()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].group, 'main')
  const paused = await compat.rpc('schedule-pause', { sessionId: 'room:main', id: String(rows[0].id), active: false })
  assert.equal(paused.tasks[0].status, 'paused')
  const gone = await compat.rpc('schedule-delete', { sessionId: 'room:main', id: String(rows[0].id) })
  assert.equal(gone.tasks.length, 0)
})

test('schedule-run says plainly that nothing runs yet', async (t) => {
  const { compat } = setup(t)
  await compat.rpc('schedule-create', { target: 'coder', title: 'X', prompt: 'p', when: { kind: 'at', at: new Date(Date.now() + 3600000).toISOString() } })
  const listed = await compat.rpc('schedules', {})
  const result = await compat.rpc('schedule-run', { id: listed.tasks[0].id, dryRun: false })
  assert.equal(result.result.outcome, 'error')
  assert.match(result.result.error, /do not run yet/)
})

test('schedule-enable returns the stored view and does not lie about a runner', async (t) => {
  const { compat } = setup(t)
  const view = await compat.rpc('schedule-enable', {})
  assert.equal(view.available, false)
  assert.equal(view.reason, 'disabled')
})

test('memory-view lists a bot notes newest first', async (t) => {
  const { compat } = setup(t)
  const view = await compat.rpc('memory-view', { botId: 'coder' })
  assert.equal(view.entries.length, 2)
  assert.equal(view.entries[0].text, 'standup is at nine')
  assert.equal(view.entries[0].scope, 'team')
  assert.equal(view.entries[1].scope, 'own')
  assert.match(view.summary.text, /standup is at nine/)
  assert.equal(view.fresh, true)
})

test('memory-view for a group lists its shared notes', async (t) => {
  const { compat } = setup(t)
  const view = await compat.rpc('memory-view', { roomId: 'main' })
  assert.ok(view.entries.some((entry) => entry.text === 'standup is at nine'))
})

test('a bot private note never shows in a group memory summary', async (t) => {
  const { compat } = setup(t)
  const view = await compat.rpc('memory-view', { roomId: 'main' })
  assert.equal(view.entries.some((entry) => entry.text === 'deploy key is in the vault'), false)
  assert.equal((view.summary?.text ?? '').includes('deploy key is in the vault'), false)
})

test('memory-view refuses an unknown bot', async (t) => {
  const { compat } = setup(t)
  await assert.rejects(compat.rpc('memory-view', { botId: 'gone' }), (error) => error.code === 'bot/not-found')
})

test('memory-ask answers by text search with no model call', async (t) => {
  const { compat } = setup(t)
  const result = await compat.rpc('memory-ask', { botId: 'coder', text: 'where is the deploy key' })
  assert.match(result.reply, /vault/)
  assert.deepEqual(result.changes, [])
  assert.equal(result.view.entries.length, 2)
})

test('memory-ask says so when nothing matches', async (t) => {
  const { compat } = setup(t)
  const result = await compat.rpc('memory-ask', { botId: 'coder', text: 'zzzqqq' })
  assert.equal(result.reply, 'No note matches that question.')
})

test('memory-ask updates a note when asked to change it', async (t) => {
  const { compat, data } = setup(t)
  data.addMemory({ bot: 'coder', text: 'test three' })
  const result = await compat.rpc('memory-ask', { botId: 'coder', text: 'Change test three to test four' })
  assert.equal(result.changes.length, 1)
  assert.equal(result.changes[0].ok, true)
  assert.equal(result.changes[0].op, 'edit')
  assert.equal(result.changes[0].text, 'test four')
  assert.ok(result.view.entries.some((entry) => entry.text === 'test four'))
  assert.ok(!result.view.entries.some((entry) => entry.text === 'test three'))
})

test('memory-ask applies change commands with the model unavailable', async (t) => {
  // The "Ask or update" box parses change/remove/add commands locally. The model
  // must never be touched for them, so an unavailable model still applies the edit.
  const dir = mkdtempSync(join(tmpdir(), 'fx-wave2-nomodel-'))
  const data = openData({ file: join(dir, 'bot.db') })
  data.createBot({ name: 'chief', instructions: 'You are chief.' })
  let modelCalls = 0
  const run = async function* () { modelCalls += 1; throw new Error('model qwen/qwen4-35b-a3b is unavailable') }
  const compat = createCompat({ data, run, workspaceDir: dir })
  t.after(() => { compat.close(); data.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

  // The exact tester sentence: an id with underscores and digits, upper case.
  const oldText = 'FX_TEST_SECTION5_UNDO_1797438199724'
  data.addMemory({ bot: 'chief', text: oldText })
  const result = await compat.rpc('memory-ask', { botId: 'chief', text: `Change ${oldText} to FX_TEST_SECTION5_UPDATED` })
  assert.equal(result.changes.length, 1)
  assert.equal(result.changes[0].ok, true)
  assert.equal(result.changes[0].op, 'edit')
  assert.equal(result.changes[0].text, 'FX_TEST_SECTION5_UPDATED')
  assert.ok(result.view.entries.some((entry) => entry.text === 'FX_TEST_SECTION5_UPDATED'))
  assert.ok(!result.view.entries.some((entry) => entry.text === oldText))
  assert.ok(data.memoryNotes({ bot: 'chief' }).some((note) => note.text === 'FX_TEST_SECTION5_UPDATED'))

  // Plain words too.
  data.addMemory({ bot: 'chief', text: 'test three' })
  const second = await compat.rpc('memory-ask', { botId: 'chief', text: 'Change test three to test four' })
  assert.equal(second.changes[0].ok, true)
  assert.equal(second.changes[0].text, 'test four')
  assert.ok(data.memoryNotes({ bot: 'chief' }).some((note) => note.text === 'test four'))

  assert.equal(modelCalls, 0, 'the command path must not call the model')
})

test('other memory endpoints stay refused', async (t) => {
  const { compat } = setup(t)
  await assert.rejects(compat.rpc('memory-forget', { botId: 'coder', scope: 'own', topic: null, text: 'x' }), (error) => error.code === 'bot/not-found')
})
