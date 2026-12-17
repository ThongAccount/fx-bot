import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile as writeDisk } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { buildTurnContext, MAX_BLOCK_BYTES, newTurnId, promptText } from '../src/context.js'
import { openData } from '../src/data.js'
import { replyTargets } from '../src/reply.js'
import { makeTools } from '../src/tools.js'
import { entriesSoFar, replyPrompt, runTurn } from '../src/turn.js'

const rmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-turn-'))
  const data = openData({ file: join(dir, 'bot', 'bot.db') })
  // Close first, remove last: after hooks run in the order they are added,
  // and Windows cannot delete a folder while its database is open.
  t.after(() => data.close())
  t.after(() => rm(dir, rmOptions))

  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createBot({ name: 'zoe', instructions: 'Write.' })
  data.createBot({ name: 'amy', instructions: 'Check.' })
  data.createGroup({ name: 'lab', adminBot: 'chief' })
  data.addMember('lab', 'zoe')
  data.addMember('lab', 'amy')

  const workDir = join(dir, 'workspace')
  await mkdir(workDir, { recursive: true })
  return { dir, data, workDir }
}

function fakeContext(bot, group, turnId) {
  return {
    signal: new AbortController().signal,
    executionId: 'exec_1',
    sessionId: 'wrun_test',
    context: { group, bot, turnId },
  }
}

test('all mode runs the admin first, then the members by join order', async (t) => {
  const { data } = await setup(t)
  const members = data.listMembers('lab').map((row) => row.bot)
  assert.deepEqual(members, ['chief', 'zoe', 'amy'], 'join order, not alphabetical')
  assert.deepEqual(
    replyTargets({ adminBot: 'chief', replyMode: 'all', members }),
    ['chief', 'zoe', 'amy'],
  )
  assert.deepEqual(
    replyTargets({ adminBot: 'chief', replyMode: 'chain', members }),
    ['chief', 'zoe', 'amy'],
    'chain runs the members in join order',
  )
})

test('a chain turn gives every bot one turn id, and bot 2 reads bot 1 reply and calls', async (t) => {
  const { data, workDir } = await setup(t)
  const tools = makeTools({ data, workDir, askApproval: async () => true })
  const readFile = tools.find((tool) => tool.name === 'read_file')
  await writeDisk(join(workDir, 'notes.md'), 'RESULT ONLY TEXT', 'utf8')

  const message = 'Check the plan.'
  const prompts = []

  await runTurn({
    group: 'lab',
    bots: ['chief', 'zoe'],
    message,
    turnId: 't-test-1',
    prompt: async (bot, run) => {
      data.appendMessage('lab', `you:${bot}`, run.message, run.turnId)
      prompts.push({
        bot,
        turnId: run.turnId,
        text: replyPrompt({ data, group: 'lab', turnId: run.turnId, message: run.message }),
      })
      if (bot === 'chief') {
        const context = fakeContext('chief', 'lab', run.turnId)
        const read = await readFile.execute({ path: 'notes.md' }, context)
        assert.equal(JSON.parse(read).text, 'RESULT ONLY TEXT')
        await readFile.execute({ path: '../escape.md' }, context)
      }
      data.appendMessage('lab', bot, bot === 'chief' ? 'I read the notes.' : 'Looks fine.', run.turnId)
    },
  })

  assert.equal(prompts.length, 2)
  assert.deepEqual(
    prompts.map((prompt) => prompt.turnId),
    ['t-test-1', 't-test-1'],
    'every bot of the turn gets the same turn id',
  )
  assert.equal(prompts[0].text, message, 'the first bot gets no block')

  const second = prompts[1].text
  assert.match(second, /^\[group lab, turn t-test-1\]/)
  assert.match(second, /Earlier in this turn:/)
  assert.match(second, /- chief: I read the notes\./)
  assert.match(second, /called read_file\(\{"path":"notes\.md"\}\) -> ok/)
  assert.match(second, /called read_file\(\{"path":"\.\.\/escape\.md"\}\) -> refused/)
  assert.ok(second.includes(`\n\n${message}`), 'the real message follows the block')
  assert.equal(second.split('Earlier in this turn:').length, 2, 'the block appears once')
  assert.doesNotMatch(second, /RESULT ONLY TEXT/, 'no tool result reaches the next bot')
  assert.doesNotMatch(second, /error/, 'no tool error text reaches the next bot')

  // The result text is only in the row the bot replied with, not in a call row.
  const calls = data.toolCallsForTurn('lab', 't-test-1')
  assert.deepEqual(
    calls.map((call) => `${call.bot}:${call.name}:${call.ok}`),
    ['chief:read_file:true', 'chief:read_file:false'],
  )
  // The result is now stored on the call row, but it must still not leak into
  // the next bot's prompt (checked above).
  assert.equal(JSON.stringify(calls).includes('RESULT ONLY TEXT'), true)
})

test('in admin mode, a second post to another bot in the same turn reads the first reply', async (t) => {
  const { data, workDir } = await setup(t)
  data.setGroupReplyMode('lab', 'admin')
  const tools = makeTools({ data, workDir, askApproval: async () => true })
  const writeFile = tools.find((tool) => tool.name === 'write_file')

  const turnId = 't-admin-1'
  assert.equal(
    replyPrompt({ data, group: 'lab', turnId, message: 'Write the plan.' }),
    'Write the plan.',
    'the first bot of the turn gets no block',
  )

  data.appendMessage('lab', 'you:chief', 'Write the plan.', turnId)
  const wrote = await writeFile.execute(
    { path: 'plan.md', content: 'PLAN' },
    fakeContext('chief', 'lab', turnId),
  )
  assert.equal(JSON.parse(wrote).ok, true)
  data.appendMessage('lab', 'chief', 'plan.md is written.', turnId)

  // Only in admin mode the admin answers, but the next reply of the turn reads it.
  const second = replyPrompt({ data, group: 'lab', turnId, message: 'Check it.' })
  assert.match(second, /^\[group lab, turn t-admin-1\]/)
  assert.match(second, /Earlier in this turn:/)
  assert.match(second, /- chief: plan\.md is written\./)
  assert.match(second, /called write_file\(\{"path":"plan\.md","content":"PLAN"\}\) -> ok/)
  assert.ok(second.endsWith('\n\nCheck it.'))
})

test('a turn with one bot gets no block', async (t) => {
  const { data } = await setup(t)
  const turnId = newTurnId()
  data.appendMessage('lab', 'you:chief', 'Solo job.', turnId)
  assert.equal(replyPrompt({ data, group: 'lab', turnId, message: 'Solo job.' }), 'Solo job.')
})

test('the direct :post path and the plain-text path get the same block', async (t) => {
  const { data } = await setup(t)
  data.setGroupReplyMode('lab', 'admin')
  const turnId = newTurnId()

  // The first reply of the turn: the admin, in admin mode.
  data.appendMessage('lab', 'you:chief', 'check the plan', turnId)
  data.appendMessage('lab', 'chief', 'The plan is ready.', turnId)

  // :post lab zoe "what next?" goes straight to one bot, same turn.
  const direct = replyPrompt({ data, group: 'lab', turnId, message: 'what next?' })
  assert.match(direct, /^\[group lab, turn [0-9a-z]+\]\nEarlier in this turn:/)
  assert.match(direct, /- chief: The plan is ready\./)
  assert.ok(direct.endsWith('\n\nwhat next?'))

  // The plain-text path, the same turn again.
  const plain = replyPrompt({ data, group: 'lab', turnId, message: 'and then?' })
  assert.match(plain, /- chief: The plan is ready\./)
  assert.ok(plain.endsWith('\n\nand then?'))
})

test('the block holds replies and calls of one turn only', async (t) => {
  const { data } = await setup(t)
  data.appendMessage('lab', 'you:chief', 'old question', 't-old')
  data.appendMessage('lab', 'chief', 'an older turn reply', 't-old')
  data.addToolCall({ group: 'lab', bot: 'chief', turnId: 't-old', name: 'read_file', args: '{}', ok: true })
  data.appendMessage('lab', 'you:chief', 'this question', 't-new')
  data.appendMessage('lab', 'chief', 'this turn reply', 't-new')

  const entries = entriesSoFar(data, 'lab', 't-new')
  assert.deepEqual(entries.map((entry) => entry.bot), ['chief'])
  const block = buildTurnContext({ group: 'lab', turnId: 't-new', entries })
  assert.match(block, /this turn reply/)
  assert.doesNotMatch(block, /an older turn reply/)
  assert.doesNotMatch(block, /old question/)
  assert.equal(block.includes('read_file'), false, 'the older call stays out too')
})

test('the block keeps one entry per bot, in the order the bots first appear', async (t) => {
  const { data } = await setup(t)
  data.appendMessage('lab', 'chief', 'first', 't-order')
  data.addToolCall({ group: 'lab', bot: 'chief', turnId: 't-order', name: 'read_file', args: '{"path":"a.md"}', ok: true })
  data.appendMessage('lab', 'zoe', 'second', 't-order')
  data.appendMessage('lab', 'chief', 'third', 't-order')

  const entries = entriesSoFar(data, 'lab', 't-order')
  assert.deepEqual(entries.map((entry) => entry.bot), ['chief', 'zoe'])
  assert.equal(entries[0].reply, 'first third')
  assert.equal(entries[0].calls.length, 1)
  assert.equal(entries[1].calls.length, 0)
})

test('the block stops at 4 KiB and keeps the latest bots', () => {
  const longReply = 'y'.repeat(2000)
  const call = { name: 'read_file', args: '{"path":"a.md"}', ok: true }
  const entries = ['one', 'two', 'three', 'four'].map((bot) => ({
    bot,
    reply: longReply,
    calls: Array.from({ length: 4 }, () => call),
  }))

  const block = buildTurnContext({ group: 'lab', turnId: 't-cut', entries })
  assert.ok(Buffer.byteLength(block, 'utf8') <= MAX_BLOCK_BYTES, `block is ${Buffer.byteLength(block)} bytes`)
  assert.match(block, /- four: /, 'the newest entry is kept')
  assert.match(block, /\(earlier entries cut\)/)
  assert.equal(block.includes('- one: '), false, 'the oldest entries go first')
  assert.match(block, /called read_file\(\{"path":"a\.md"\}\) -> ok/)
})

test('the block cuts a reply at 2000 chars and args at 300 chars', () => {
  const block = buildTurnContext({
    group: 'lab',
    turnId: 't-cut2',
    entries: [{ bot: 'chief', reply: 'z'.repeat(3000), calls: [{ name: 'write_file', args: `{"path":"${'a'.repeat(600)}"}`, ok: false }] }],
  })
  const replyLine = block.split('\n').find((line) => line.startsWith('- chief: '))
  assert.equal(replyLine.length, '- chief: '.length + 2000)
  assert.ok(replyLine.endsWith('…'))
  const callLine = block.split('\n').find((line) => line.includes('called write_file'))
  assert.ok(callLine.length < 340, 'the arguments are cut')
  assert.match(callLine, / -> refused$/)
})

test('a tool call row keeps the name, the cut arguments and ok only', async (t) => {
  const { data } = await setup(t)
  data.addToolCall({
    group: 'lab',
    bot: 'chief',
    turnId: 't-store',
    name: 'write_file',
    args: JSON.stringify({ path: 'a.md', content: 'c'.repeat(2000) }),
    ok: false,
  })
  const [call] = data.toolCallsForTurn('lab', 't-store')
  assert.equal(call.name, 'write_file')
  assert.equal(call.args.length, 1000)
  assert.equal(call.ok, false)
  assert.equal(call.result, null)
  assert.equal(data.toolCallsForBot('lab', 'chief').length, 1)
})

test('an old database gets the turn_id column, and its rows keep null', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-migrate-'))
  const file = join(dir, 'bot', 'bot.db')
  await mkdir(join(dir, 'bot'), { recursive: true })

  // The shape this app had before turn ids.
  const old = new DatabaseSync(file)
  old.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_name TEXT NOT NULL,
      author TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO messages (group_name, author, text, created_at) VALUES ('lab', 'chief', 'old row', '2026-01-01T00:00:00.000Z');
  `)
  old.close()

  const data = openData({ file })
  t.after(() => data.close())
  // After the old handle above is closed and this one is closed by the hook
  // just added, remove the folder last.
  t.after(() => rm(dir, rmOptions))

  const columns = data.recentMessages('lab', 1)
  assert.equal(columns.length, 1)
  assert.equal(columns[0].text, 'old row')
  assert.equal(columns[0].turn_id, null, 'an old row keeps a null turn id')

  data.appendMessage('lab', 'chief', 'new row', 't-after')
  const both = data.recentMessages('lab', 10)
  assert.deepEqual(both.map((row) => row.turn_id), [null, 't-after'])
  assert.deepEqual(data.turnReplies('lab', 't-after').map((row) => row.text), ['new row'])
})

test('a turn id is short and different each time', () => {
  const first = newTurnId()
  const second = newTurnId()
  assert.match(first, /^t[0-9a-z]+$/)
  assert.equal(first === second, false)
  assert.equal(promptText('', 'hi'), 'hi')
  assert.equal(promptText('block', 'hi'), 'block\n\nhi')
})
