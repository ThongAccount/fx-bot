import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { buildTurnContext, MAX_BLOCK_BYTES, newTurnId, promptText } from '../src/context.js'
import { openData } from '../src/data.js'
import { replyTargets } from '../src/reply.js'
import { makeTools } from '../src/tools.js'
import { runTurn } from '../src/turn.js'

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-turn-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const data = openData({ file: join(dir, 'bot', 'bot.db') })
  t.after(() => data.close())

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
    'chain is the same as all',
  )
})

test('a chain turn gives bot 2 bot 1 reply and tool names, but no tool result', async (t) => {
  const { data, workDir } = await setup(t)
  const tools = makeTools({ data, workDir })
  const readFile = tools.find((tool) => tool.name === 'read_file')
  const writeFile = tools.find((tool) => tool.name === 'write_file')

  const message = 'Check the plan.'
  const prompts = []
  const turnId = 't-test-1'

  await runTurn({
    data,
    group: 'lab',
    bots: ['chief', 'zoe'],
    message,
    turnId,
    prompt: async (bot, { text, turnId: given }) => {
      prompts.push({ bot, text, turnId: given })
      if (bot !== 'chief') {
        data.appendMessage('lab', bot, 'Looks fine to me.', given)
        return
      }

      const context = fakeContext('chief', 'lab', turnId)
      // One call that works, one that is refused, one whose text must stay out.
      const written = await writeFile.execute({ path: 'plan.md', content: 'SECRET FILE BODY' }, context)
      assert.equal(JSON.parse(written).ok, true)
      const read = await readFile.execute({ path: 'plan.md' }, context)
      assert.equal(JSON.parse(read).text, 'SECRET FILE BODY')
      await readFile.execute({ path: '../escape.md' }, context)
      data.appendMessage('lab', 'chief', 'I wrote plan.md, then read it back.', given)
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
  assert.match(second, /^\[group lab, turn t-test-1, you are 2 of 2\]/)
  assert.match(second, /Earlier in this turn:/)
  assert.match(second, /- chief: I wrote plan\.md, then read it back\./)
  assert.match(second, /called write_file\(\{"path":"plan\.md","content":"SECRET FILE BODY"\}\) -> ok/)
  assert.match(second, /called read_file\(\{"path":"plan\.md"\}\) -> ok/)
  assert.match(second, /called read_file\(\{"path":"\.\.\/escape\.md"\}\) -> refused/)
  assert.ok(second.includes(`\n\n${message}`), 'the real message follows the block')
  assert.equal(second.split('Earlier in this turn:').length, 2, 'the block appears once')
  assert.doesNotMatch(second, /error/, 'no tool error text reaches the next bot')

  // The result text is only in the row the bot replied with, not in a call row.
  const calls = data.toolCallsForTurn('lab', turnId)
  assert.deepEqual(
    calls.map((call) => `${call.bot}:${call.name}:${call.ok}`),
    ['chief:write_file:true', 'chief:read_file:true', 'chief:read_file:false'],
  )
  assert.equal(JSON.stringify(calls).includes('were refused'), false)
})

test('the block holds replies and calls of one turn only', async (t) => {
  const { data } = await setup(t)
  data.appendMessage('lab', 'you:chief', 'old question', 't-old')
  data.appendMessage('lab', 'chief', 'an older turn reply', 't-old')
  data.addToolCall({ group: 'lab', bot: 'chief', turnId: 't-old', name: 'read_file', args: '{}', ok: true })
  data.appendMessage('lab', 'you:chief', 'this question', 't-new')
  data.appendMessage('lab', 'chief', 'this turn reply', 't-new')

  const entries = [
    { bot: 'chief', reply: data.turnReplies('lab', 't-new')[0].text, calls: data.toolCallsForTurn('lab', 't-new') },
  ]
  const block = buildTurnContext({ group: 'lab', turnId: 't-new', position: 2, total: 2, entries })
  assert.match(block, /this turn reply/)
  assert.doesNotMatch(block, /an older turn reply/)
  assert.doesNotMatch(block, /old question/)
  assert.equal(block.includes('read_file'), false, 'the older call stays out too')
})

test('the block stops at 4 KiB and keeps the latest bots', () => {
  const longReply = 'y'.repeat(2000)
  const call = { name: 'read_file', args: '{"path":"a.md"}', ok: true }
  const entries = ['one', 'two', 'three', 'four'].map((bot) => ({
    bot,
    reply: longReply,
    calls: Array.from({ length: 4 }, () => call),
  }))

  const block = buildTurnContext({ group: 'lab', turnId: 't-cut', position: 5, total: 5, entries })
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
    position: 2,
    total: 2,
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
  assert.equal('result' in call, false)
  assert.equal(data.toolCallsForBot('lab', 'chief').length, 1)
})

test('an old database gets the turn_id column, and its rows keep null', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-migrate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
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
