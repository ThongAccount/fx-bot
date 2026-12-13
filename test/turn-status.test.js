import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { createApprovals } from '../src/approvals.js'
import { buildTurnMap, createCompat } from '../src/dscompat.js'
import { buildState, createApp } from '../src/web.js'

// The window draws its status lines from the same helper the transcript
// uses. It is checked here through its source text, because importing the
// transcript pulls the whole vendored client (which needs packages a
// plain `node --test` run does not install); the helper itself is pure
// over a turn record, so the checks below run it directly.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const transcriptSource = readFileSync(fileURLToPath(new URL('../web/app/ui/src/chat-transcript.js', import.meta.url)), 'utf8')
const { turnStatusLines } = await import(`data:text/javascript,${encodeURIComponent([
  "const t = (key, params = {}) => Object.entries(params).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, v), key)",
  transcriptSource.match(/export function turnStatusLine[\s\S]*?(?=\nconst PendingUserRows)/)?.[0].replace('export function', 'function') ?? '',
].join('\n'))}`)

/**
 * Turn status under the just-sent message: the window and `/simple` both
 * read the same `turns` record the compat layer keeps while a turn runs.
 * The `run` stub below is controllable: it reports progress through the
 * `onProgress` the engine would call, and waits on a gate the test opens,
 * so the states can be read one by one. No model is involved.
 */
function setup(t, { mode = 'admin', failBots = new Set(), gateAll = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-turn-status-'))
  const data = openData({ file: join(dir, 'bot.db') })
  data.createBot({ name: 'chief', instructions: 'You are chief.', model: null })
  data.createBot({ name: 'coder', instructions: 'You are coder.', model: 'deepseek-chat' })
  data.createGroup({ name: 'main', adminBot: 'chief', replyMode: mode })
  data.addMember('main', 'coder')

  // gate: each bot's run pauses until the test opens its gate (or all gates).
  const gates = new Map()
  const gateFor = (bot) => {
    if (!gates.has(bot)) {
      let open
      const promise = new Promise((resolve) => { open = resolve })
      gates.set(bot, { promise, open })
    }
    return gates.get(bot)
  }
  const started = new Set()
  const run = async function* ({ group, bots, message, turnId, onProgress }) {
    for (const bot of bots) {
      started.add(bot)
      onProgress?.({ group, bot, turnId, phase: 'thinking', tool: null })
      await gateFor(bot).promise
      onProgress?.({ group, bot, turnId, phase: 'tool', tool: 'write_file' })
      await gateFor(`${bot}:tool`).promise
      if (failBots.has(bot)) {
        onProgress?.({ group, bot, turnId, phase: 'error', tool: null })
        yield { bot, text: '', error: 'boom' }
        continue
      }
      const text = `reply from ${bot}`
      data.appendMessage(group, bot, text, turnId)
      onProgress?.({ group, bot, turnId, phase: 'thinking', tool: null })
      yield { bot, text }
    }
  }

  const approvals = createApprovals({ data })
  const compat = createCompat({ data, run, approvals })
  const app = createApp({ data, run, compat })

  t.after(() => {
    for (const gate of gates.values()) gate.open()
    compat.close()
    data.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return {
    data, compat, app, approvals, started,
    openGate: (bot) => gateFor(bot).open(),
    openToolGate: (bot) => gateFor(`${bot}:tool`).open(),
  }
}

async function tick(times = 10) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function withServer(app, fn) {
  const server = createServer((req, res) => {
    app.handle(req, res).catch(() => {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    return await fn(base)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function parseEvents(text) {
  return text
    .split('\n\n')
    .map((block) => block.split('\n'))
    .filter((lines) => lines.some((line) => line.startsWith('event:')))
    .map((lines) => ({
      event: lines.find((line) => line.startsWith('event:')).slice(6).trim(),
      data: JSON.parse(lines.find((line) => line.startsWith('data:')).slice(5).trim()),
    }))
}

test('state carries the running turn: thinking, then the tool, then gone', async (t) => {
  const { compat, openGate, openToolGate } = setup(t)
  await compat.rpc('send', { sessionId: 'room:main', text: 'Plan it' })
  await tick()

  let state = await compat.rpc('state', {})
  assert.deepEqual(Object.keys(state.turns), ['main'])
  assert.equal(state.turns.main.bots[0].phase, 'thinking')
  assert.deepEqual(turnStatusLines(state.turns.main), ['chief is thinking'])

  openGate('chief')
  await tick()
  state = await compat.rpc('state', {})
  assert.equal(state.turns.main.bots[0].phase, 'tool')
  assert.equal(state.turns.main.bots[0].tool, 'write_file')
  assert.deepEqual(turnStatusLines(state.turns.main), ['chief is using write_file'])

  openToolGate('chief')
  await compat.waitIdle()
  state = await compat.rpc('state', {})
  assert.equal('main' in state.turns, false, 'a finished turn leaves the map')
  assert.equal(turnStatusLines(state.turns.main), null)
})

test('the turns map also rides in work, and the old state keys are unchanged', async (t) => {
  const { compat, openGate, openToolGate } = setup(t)
  const before = await compat.rpc('state', {})
  assert.deepEqual(before.turns, {})
  assert.deepEqual(before.work.turns, {})
  assert.ok(Array.isArray(before.bots) && Array.isArray(before.rooms), 'roster keys stay')
  assert.deepEqual(before.work.approvals, [])

  await compat.rpc('send', { sessionId: 'room:main', text: 'hi' })
  await tick()
  const running = await compat.rpc('state', {})
  assert.deepEqual(running.work.turns, running.turns, 'both surfaces read one record')

  openGate('chief')
  openToolGate('chief')
  await compat.waitIdle()
})

test('a pending approval marks the bot waiting, with the tool it waits on', async (t) => {
  const { compat, data, openGate, openToolGate } = setup(t)
  await compat.rpc('send', { sessionId: 'room:main', text: 'Write it' })
  await tick()
  openGate('chief')
  await tick()

  const ask = data.createApproval({
    group: 'main', bot: 'chief', turnId: compat.turnProgress().main.turnId,
    name: 'write_file', args: JSON.stringify({ path: 'a.md', content: 'x' }),
  })
  const state = await compat.rpc('state', {})
  const entry = state.turns.main.bots[0]
  assert.equal(entry.waiting, true)
  assert.equal(entry.tool, 'write_file')
  assert.deepEqual(turnStatusLines(state.turns.main), ['chief is waiting for your approval'])

  data.decideApproval(ask.id, 'allowed')
  const after = await compat.rpc('state', {})
  assert.equal(after.turns.main.bots[0].waiting, false, 'a decided ask stops waiting')
  assert.deepEqual(turnStatusLines(after.turns.main), ['chief is using write_file'])

  openToolGate('chief')
  await compat.waitIdle()
})

test('all mode lists every working bot; replying drops just that bot', async (t) => {
  const { compat, openGate, openToolGate } = setup(t, { mode: 'all' })
  await compat.rpc('send', { sessionId: 'room:main', text: 'Everyone' })
  await tick()

  let state = await compat.rpc('state', {})
  assert.deepEqual(state.turns.main.bots.map((b) => b.botId), ['chief', 'coder'])
  assert.deepEqual(turnStatusLines(state.turns.main), ['chief is thinking', 'coder is thinking'])

  openGate('chief')
  openToolGate('chief')
  await tick()
  state = await compat.rpc('state', {})
  assert.deepEqual(state.turns.main.bots.map((b) => b.botId), ['coder'])
  assert.deepEqual(turnStatusLines(state.turns.main), ['coder is thinking'], 'the reply took the first line away')

  openGate('coder')
  openToolGate('coder')
  await compat.waitIdle()
  state = await compat.rpc('state', {})
  assert.equal('main' in state.turns, false)
})

test('chain mode shows the current bot and hints that the others follow', async (t) => {
  const { compat, openGate, openToolGate } = setup(t, { mode: 'chain' })
  await compat.rpc('send', { sessionId: 'room:main', text: 'In order' })
  await tick()

  let state = await compat.rpc('state', {})
  assert.equal(state.turns.main.mode, 'chain')
  assert.deepEqual(turnStatusLines(state.turns.main), ['chief is thinking', 'and 1 more follow'])

  openGate('chief')
  openToolGate('chief')
  await tick()
  state = await compat.rpc('state', {})
  assert.deepEqual(turnStatusLines(state.turns.main), ['coder is thinking'])

  openGate('coder')
  openToolGate('coder')
  await compat.waitIdle()
})

test('a failed bot stays as a plain error line until the next send', async (t) => {
  const { compat, openGate, openToolGate } = setup(t, { failBots: new Set(['chief']) })
  await compat.rpc('send', { sessionId: 'room:main', text: 'Try it' })
  await tick()
  openGate('chief')
  await tick()
  openToolGate('chief')
  await compat.waitIdle()

  let state = await compat.rpc('state', {})
  assert.equal(state.turns.main.phase, 'error')
  assert.deepEqual(turnStatusLines(state.turns.main), ['chief could not finish'])

  // The next send replaces the record instead of leaving the error hanging.
  await compat.rpc('send', { sessionId: 'room:main', text: 'Again' })
  await tick()
  state = await compat.rpc('state', {})
  assert.equal(state.turns.main.bots[0].phase, 'error', 'the new turn runs to the same failure (its gates are open)')
  assert.deepEqual(turnStatusLines(state.turns.main), ['chief could not finish'])

  await compat.waitIdle()
})

test('buildTurnMap is pure over raw records and pending approvals', async (t) => {
  const { data } = setup(t)
  const map = buildTurnMap(data, {
    main: {
      turnId: 't1', mode: 'admin', phase: 'thinking', next: ['chief'],
      bots: [{ botId: 'chief', phase: 'tool', tool: 'write_file' }],
    },
  })
  assert.equal(map.main.bots[0].waiting, false)
  assert.equal(map.main.bots[0].tool, 'write_file')
  assert.deepEqual(buildTurnMap(data, {}), {})
  assert.deepEqual(buildTurnMap(data), {})
})

test('buildState carries compat turns for the plain page, additively', async (t) => {
  const { data, compat, openGate, openToolGate } = setup(t)
  assert.deepEqual(buildState(data).turns, {}, 'no compat, no turns: the old shape alone')

  await compat.rpc('send', { sessionId: 'room:main', text: 'hi' })
  await tick()
  const state = buildState(data, new Map(), compat.turnProgress())
  assert.equal(state.turns.main.bots[0].phase, 'thinking')
  assert.equal(state.groups[0].name, 'main', 'group keys stay')

  openGate('chief')
  openToolGate('chief')
  await compat.waitIdle()
})

test('/simple keeps reply/done in order, with status events between them', async (t) => {
  const { app, openGate, openToolGate } = setup(t)
  const text = await withServer(app, async (base) => {
    setImmediate(async () => {
      await tick()
      openGate('chief')
      await tick()
      openToolGate('chief')
    })
    const response = await fetch(`${base}/api/groups/main/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/event-stream/)
    return response.text()
  })

  const events = parseEvents(text)
  const names = events.map((entry) => entry.event)
  assert.equal(names.at(-1), 'done', 'done still ends the stream')
  assert.deepEqual(names.filter((name) => name === 'done'), ['done'], 'done exactly once')
  assert.deepEqual(names.filter((name) => name === 'reply'), ['reply'])
  assert.ok(names.includes('status'), 'status events ride along (additive)')

  const statuses = events.filter((entry) => entry.event === 'status')
  assert.equal(statuses[0].data.bots[0].phase, 'thinking')
  assert.ok(statuses.some((entry) => entry.data.bots[0]?.phase === 'tool'), 'the tool phase is reported')
  assert.equal(events.find((entry) => entry.event === 'reply').data.text, 'reply from chief')
  assert.equal(events.at(-1).data.bots.length, 1)
})

test('/simple ends once with a failed line when a bot fails', async (t) => {
  const { app, openGate, openToolGate } = setup(t, { failBots: new Set(['chief']) })
  const text = await withServer(app, async (base) => {
    setImmediate(async () => {
      await tick()
      openGate('chief')
      await tick()
      openToolGate('chief')
    })
    const response = await fetch(`${base}/api/groups/main/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    })
    assert.equal(response.status, 200)
    return response.text()
  })

  const events = parseEvents(text)
  assert.deepEqual(events.map((e) => e.event).filter((name) => name === 'done'), ['done'])
  const lastStatus = events.filter((e) => e.event === 'status').at(-1)
  assert.equal(lastStatus.data.bots[0].phase, 'error')
  assert.deepEqual(
    turnStatusLines({ ...lastStatus.data, groupId: 'main' }),
    ['chief could not finish'],
  )
})

test('the line helpers map every phase the backend reports', () => {
  assert.equal(turnStatusLines(null), null)
  assert.equal(turnStatusLines({ mode: 'admin', bots: [] }), null)
  assert.deepEqual(
    // `next` is the targets still to answer, working one first (see startTurn).
    turnStatusLines({ mode: 'chain', bots: [{ botId: 'coder', phase: 'tool', tool: 'read_file' }], next: ['coder', 'scout'] }),
    ['coder is using read_file', 'and 1 more follow'],
  )
  assert.deepEqual(
    turnStatusLines({ mode: 'all', bots: [{ botId: 'chief', phase: 'error' }, { botId: 'coder', phase: 'thinking' }] }),
    ['chief could not finish', 'coder is thinking'],
  )
  assert.deepEqual(
    turnStatusLines({ mode: 'admin', bots: [{ botId: 'chief', phase: 'tool', tool: 'write_file', waiting: true }] }),
    ['chief is waiting for your approval'],
  )
})
