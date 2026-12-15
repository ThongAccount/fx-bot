import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { openData } from '../src/data.js'
import { createApprovals } from '../src/approvals.js'
import { createCompat } from '../src/dscompat.js'
import { askTurn } from '../src/engine.js'

/**
 * Wave-1 endpoints: delete-bot, duplicate-bot, set-main, delete-room,
 * stop-chat, stop-member-work, stop-room-work, changes-check.
 * Stubs are gated: a run waits until the test opens its gate or its abort
 * signal fires, the way the real engine ends a cancelled turn. No model.
 */
function setup(t, { gating = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-wave1-'))
  const work = join(dir, 'workspace')
  mkdirSync(work, { recursive: true })
  const data = openData({ file: join(dir, 'bot.db') })
  data.createBot({ name: 'chief', instructions: 'You are chief.', model: null })
  data.createBot({ name: 'coder', instructions: 'You are coder.', model: 'deepseek-chat' })
  data.createGroup({ name: 'main', adminBot: 'chief', replyMode: 'admin' })
  data.addMember('main', 'coder')
  data.addMemory({ bot: 'coder', text: 'coder note' })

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

  const approvals = createApprovals({ data })
  const compat = createCompat({ data, run, approvals, workspaceDir: work })

  t.after(() => {
    for (const gate of gates.values()) gate.open()
    compat.close()
    data.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { dir, work, data, compat, approvals, gateFor }
}

async function tick(attempts = 50) {
  for (let i = 0; i < attempts; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

test('delete-bot removes the bot, its memberships, notes and sessions, and bumps the revision', async (t) => {
  const { data, compat } = setup(t, { gating: false })
  data.setSessionId('main', 'coder', 'sess-coder')
  const before = compat.revision()
  const result = await compat.rpc('delete-bot', { id: 'coder' })
  assert.equal(result, true)
  assert.equal(compat.revision(), before + 1)
  assert.equal(data.getBot('coder'), null)
  assert.deepEqual(data.listMembers('main').map((row) => row.bot), ['chief'])
  assert.equal(data.getSessionId('main', 'coder'), null)
  assert.deepEqual(data.searchMemories({ bot: 'coder' }), [])
  const state = await compat.rpc('state', {})
  assert.deepEqual(state.bots.map((bot) => bot.id), ['bot:chief'])
})

test('delete-bot refuses a bot with a running turn, with a clear code', async (t) => {
  const { data, compat, gateFor } = setup(t)
  await compat.rpc('send', { sessionId: 'room:main', text: 'hi' })
  await tick()
  await assert.rejects(compat.rpc('delete-bot', { id: 'chief' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.match(error.message, /while its turn is running/)
    return true
  })
  assert.ok(data.getBot('chief'))
  gateFor('chief').open()
  await compat.waitIdle()
})

test('delete-bot refuses a bot with a pending approval', async (t) => {
  const { data, compat } = setup(t, { gating: false })
  data.createApproval({ group: 'main', bot: 'coder', turnId: 't1', name: 'write_file', args: '{"path":"a.txt"}' })
  await assert.rejects(compat.rpc('delete-bot', { id: 'coder' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.match(error.message, /approval is waiting/)
    return true
  })
  assert.ok(data.getBot('coder'))
})

test('delete-bot refuses an unknown bot', async (t) => {
  const { compat } = setup(t, { gating: false })
  await assert.rejects(compat.rpc('delete-bot', { id: 'ghost' }), (error) => error.code === 'bot/not-found')
})

test('duplicate-bot copies name with a suffix, instructions and model, with no memberships', async (t) => {
  const { data, compat } = setup(t, { gating: false })
  const before = compat.revision()
  const copy = await compat.rpc('duplicate-bot', { id: 'coder' })
  assert.equal(compat.revision(), before + 1)
  assert.equal(copy.id, 'bot:coder-copy')
  assert.equal(copy.instructions, 'You are coder.')
  assert.equal(copy.model, 'deepseek-chat')
  assert.deepEqual(data.groupsForBot('coder-copy'), [])
  assert.deepEqual(data.searchMemories({ bot: 'coder-copy' }), [])
  const again = await compat.rpc('duplicate-bot', { id: 'coder' })
  assert.equal(again.id, 'bot:coder-copy-2')
})

test('duplicate-bot refuses an unknown bot', async (t) => {
  const { compat } = setup(t, { gating: false })
  await assert.rejects(compat.rpc('duplicate-bot', { id: 'ghost' }), (error) => error.code === 'bot/not-found')
})

test('set-main marks the bot as the main bot shown in state', async (t) => {
  const { compat } = setup(t, { gating: false })
  const before = compat.revision()
  assert.equal(await compat.rpc('set-main', { id: 'coder' }), true)
  assert.equal(compat.revision(), before + 1)
  let state = await compat.rpc('state', {})
  assert.equal(state.mainBotId, 'bot:coder')
  assert.deepEqual(state.mainBotIds, ['bot:coder'])
  assert.equal(await compat.rpc('set-main', { id: 'chief' }), true)
  state = await compat.rpc('state', {})
  assert.equal(state.mainBotId, 'bot:chief')
  assert.deepEqual(state.mainBotIds, ['bot:chief'])
})

test('set-main refuses an unknown bot', async (t) => {
  const { compat } = setup(t, { gating: false })
  await assert.rejects(compat.rpc('set-main', { id: 'ghost' }), (error) => error.code === 'bot/not-found')
})

test('data.setBotMain keeps only one main bot', async (t) => {
  const { data } = setup(t, { gating: false })
  data.setBotMain('coder', true)
  assert.equal(data.getBot('coder').main, true)
  data.setBotMain('chief', true)
  assert.equal(data.getBot('chief').main, true)
  assert.equal(data.getBot('coder').main, false)
  data.setBotMain('chief', false)
  assert.equal(data.getBot('chief').main, false)
})

test('delete-room removes the group, its messages and its tool calls, and bumps the revision', async (t) => {
  const { data, compat } = setup(t, { gating: false })
  data.createGroup({ name: 'side', adminBot: 'chief', replyMode: 'admin' })
  data.appendMessage('side', 'chief', 'hello side', 't9')
  data.addToolCall({ group: 'side', bot: 'chief', turnId: 't9', name: 'write_file', args: '{"path":"x.txt"}', ok: true })
  const before = compat.revision()
  assert.equal(await compat.rpc('delete-room', { id: 'side' }), true)
  assert.equal(compat.revision(), before + 1)
  assert.equal(data.getGroup('side'), null)
  assert.deepEqual(data.toolCallsSince('side', null), [])
  const state = await compat.rpc('state', {})
  assert.deepEqual(state.rooms.map((room) => room.id), ['room:main'])
})

test('delete-room refuses to delete the last group', async (t) => {
  const { data, compat } = setup(t, { gating: false })
  await assert.rejects(compat.rpc('delete-room', { id: 'main' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.match(error.message, /last group/)
    return true
  })
  assert.ok(data.getGroup('main'))
})

test('delete-room refuses while a turn runs in it', async (t) => {
  const { data, compat, gateFor } = setup(t)
  data.createGroup({ name: 'side', adminBot: 'chief', replyMode: 'admin' })
  await compat.rpc('send', { sessionId: 'room:side', text: 'hi' })
  await tick()
  await assert.rejects(compat.rpc('delete-room', { id: 'side' }), (error) => {
    assert.equal(error.code, 'bot/refused')
    assert.match(error.message, /while a turn is running/)
    return true
  })
  assert.ok(data.getGroup('side'))
  gateFor('chief').open()
  await compat.waitIdle()
})

test('stop-chat ends the running turn and leaves a stopped status, not a hang', async (t) => {
  const { compat } = setup(t)
  await compat.rpc('send', { sessionId: 'room:main', text: 'hi' })
  await tick()
  const running = await compat.rpc('state', {})
  assert.equal(running.turns.main.phase, 'thinking')
  const before = compat.revision()
  assert.equal(await compat.rpc('stop-chat', { botId: 'chief' }), true)
  assert.ok(compat.revision() > before)
  await compat.waitIdle()
  const state = await compat.rpc('state', {})
  assert.equal(state.turns.main.phase, 'stopped')
  assert.equal(state.turns.main.bots[0].phase, 'stopped')
  const log = await compat.rpc('room-chat', { roomId: 'main' })
  assert.ok(log.items.some((item) => item.kind === 'user'))
})

test('stop-chat with no running turn is a no-op that returns true', async (t) => {
  const { compat } = setup(t, { gating: false })
  assert.equal(await compat.rpc('stop-chat', { botId: 'chief' }), true)
})

test('stop-chat refuses an unknown bot', async (t) => {
  const { compat } = setup(t, { gating: false })
  await assert.rejects(compat.rpc('stop-chat', { botId: 'ghost' }), (error) => error.code === 'bot/not-found')
})

test('stop-member-work stops only that member in that group', async (t) => {
  const { data, compat, gateFor } = setup(t)
  data.setGroupReplyMode('main', 'all')
  await compat.rpc('send', { sessionId: 'room:main', text: 'hi all' })
  await tick()
  const before = compat.revision()
  assert.equal(await compat.rpc('stop-member-work', { roomId: 'main', botId: 'chief' }), true)
  assert.ok(compat.revision() > before)
  gateFor('chief').open()
  gateFor('coder').open()
  await compat.waitIdle()
  const state = await compat.rpc('state', {})
  // chief stopped; coder answered, so no coder line remains.
  assert.equal(state.turns.main.phase, 'stopped')
  assert.deepEqual(state.turns.main.bots.map((entry) => [entry.botId, entry.phase]), [['chief', 'stopped']])
})

test('stop-member-work refuses a bot that is not a member', async (t) => {
  const { compat } = setup(t, { gating: false })
  await assert.rejects(compat.rpc('stop-member-work', { roomId: 'main', botId: 'ghost' }), (error) => error.code === 'bot/not-found')
})

test('stop-room-work stops every running turn in the group', async (t) => {
  const { data, compat, gateFor } = setup(t)
  data.setGroupReplyMode('main', 'all')
  await compat.rpc('send', { sessionId: 'room:main', text: 'hi all' })
  await tick()
  const before = compat.revision()
  assert.equal(await compat.rpc('stop-room-work', { roomId: 'main' }), true)
  assert.ok(compat.revision() > before)
  gateFor('chief').open()
  gateFor('coder').open()
  await compat.waitIdle()
  const state = await compat.rpc('state', {})
  assert.equal(state.turns.main.phase, 'stopped')
  assert.ok(state.turns.main.bots.every((entry) => entry.phase === 'stopped'))
})

test('stop-room-work refuses an unknown room', async (t) => {
  const { compat } = setup(t, { gating: false })
  await assert.rejects(compat.rpc('stop-room-work', { roomId: 'ghost' }), (error) => error.code === 'bot/not-found')
})

test('changes-check answers true when a recorded file still exists in the workspace', async (t) => {
  const { data, compat, work } = setup(t, { gating: false })
  writeFileSync(join(work, 'note.txt'), 'hello\n')
  data.addToolCall({ group: 'main', bot: 'chief', turnId: 't1', name: 'write_file', args: JSON.stringify({ path: 'note.txt' }), ok: true })
  assert.equal(await compat.rpc('changes-check', { sessionId: 'room:main', seq: 1 }), true)
})

test('changes-check answers false with no recorded file work', async (t) => {
  const { compat } = setup(t, { gating: false })
  assert.equal(await compat.rpc('changes-check', { sessionId: 'room:main', seq: 1 }), false)
})

test('changes-check answers false for a bad seq and an unknown session, and does not bump the revision', async (t) => {
  const { compat } = setup(t, { gating: false })
  const before = compat.revision()
  assert.equal(await compat.rpc('changes-check', { sessionId: 'room:main', seq: 'x' }), false)
  assert.equal(await compat.rpc('changes-check', { sessionId: 'room:ghost', seq: 1 }), false)
  assert.equal(await compat.rpc('changes-check', { sessionId: 'nonsense', seq: 1 }), false)
  assert.equal(compat.revision(), before)
})

test('engine: an aborted signal ends the model call as a stopped reply', async (t) => {
  const { data } = setup(t, { gating: false })
  const controller = new AbortController()
  let prompts = 0
  const turn = {
    messageId: 'm1',
    result: (async () => {
      await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }))
      return { stopReason: 'cancelled', usage: {} }
    })(),
    [Symbol.asyncIterator]: async function* () {
      await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }))
    },
  }
  const getAgent = () => ({
    newSessionId: async () => 'sess-1',
    session: () => ({
      prompt: (input, options) => {
        prompts += 1
        assert.equal(options.signal.aborted, false)
        queueMicrotask(() => controller.abort(new Error('stopped by the user')))
        return turn
      },
    }),
  })
  const replies = []
  for await (const reply of askTurn({ data, getAgent, group: 'main', bots: ['chief'], message: 'hi', signal: controller.signal })) {
    replies.push(reply)
  }
  assert.equal(prompts, 1)
  assert.deepEqual(replies, [{ bot: 'chief', text: '', error: 'stopped', stopped: true }])
})

test('engine: stopBot skips a bot that has not run yet', async (t) => {
  const { data } = setup(t, { gating: false })
  let prompts = 0
  const getAgent = () => ({
    newSessionId: async () => 'sess-1',
    session: () => ({
      prompt: () => {
        prompts += 1
        return {
          messageId: 'm1',
          result: Promise.resolve({ stopReason: 'end_turn', usage: {} }),
          [Symbol.asyncIterator]: async function* () {
            yield { type: 'text_delta', delta: 'done' }
          },
        }
      },
    }),
  })
  const replies = []
  for await (const reply of askTurn({ data, getAgent, group: 'main', bots: ['chief', 'coder'], message: 'hi', stopBot: (bot) => bot === 'coder' })) {
    replies.push(reply)
  }
  assert.equal(prompts, 1)
  assert.equal(replies[0].text, 'done')
  assert.deepEqual(replies[1], { bot: 'coder', text: '', error: 'stopped', stopped: true })
})

test('an old database without is_main gains the column and defaults to not main', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fx-wave1-old-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const file = join(dir, 'old.db')
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE bots (name TEXT PRIMARY KEY, instructions TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO bots VALUES ('solo', 'You are solo.', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');`)
  db.close()
  const data = openData({ file })
  t.after(() => data.close())
  assert.equal(data.getBot('solo').main, false)
})
