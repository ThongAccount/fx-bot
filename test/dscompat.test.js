import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { createCompat } from '../src/dscompat.js'
import { createApp } from '../src/web.js'

/** The vendored window's channel, on a temporary database and a reply stub. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'fx-compat-'))
  const data = openData({ file: join(dir, 'bot.db') })
  data.createBot({ name: 'chief', instructions: 'You are chief.', model: null })
  data.createBot({ name: 'coder', instructions: 'You are coder.', model: 'deepseek-chat' })
  data.createGroup({ name: 'main', adminBot: 'chief', replyMode: 'admin' })
  data.addMember('main', 'coder')

  const turns = []
  const run = async function* ({ group, bots, message, turnId }) {
    for (const bot of bots) {
      turns.push({ group, bot, message, turnId })
      const text = `reply from ${bot}`
      data.appendMessage(group, bot, text, turnId)
      yield { bot, text }
    }
  }

  const compat = createCompat({ data, run })
  const app = createApp({ data, run, compat })
  return {
    data,
    app,
    compat,
    turns,
    close() {
      compat.close()
      data.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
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

test('state returns the bots and groups in the shape the window reads', async () => {
  const { compat, close } = setup()
  try {
    const state = await compat.rpc('state', {})
    assert.equal(state.ready, true)
    assert.deepEqual(state.bots.map((bot) => bot.id), ['chief', 'coder'])
    assert.equal(state.bots[0].sessionId, 'dm:chief')
    assert.equal(state.bots[0].model, state.bots[0].model)
    assert.equal(state.rooms.length, 1)
    assert.equal(state.rooms[0].id, 'main')
    assert.equal(state.rooms[0].sessionId, 'room:main')
    assert.deepEqual(state.rooms[0].members, ['chief', 'coder'])
    assert.equal(state.rooms[0].mode, 'admin')
  } finally {
    close()
  }
})

test('room-chat turns stored rows into user and bot items', async () => {
  const { data, compat, close } = setup()
  try {
    data.appendMessage('main', 'you:chief', 'Hi both', 't1')
    data.appendMessage('main', 'chief', 'Hello', 't1')
    const page = await compat.rpc('room-chat', { roomId: 'main' })
    assert.equal(page.items.length, 2)
    assert.equal(page.items[0].kind, 'user')
    assert.equal(page.items[0].text, 'Hi both')
    assert.equal(page.items[1].kind, 'bot')
    assert.equal(page.items[1].botId, 'chief')
    assert.equal(page.items[1].name, 'chief')
    assert.match(page.items[1].color, /^#[0-9a-f]{6}$/)
    assert.equal(page.tip.sessionId, 'room:main')
  } finally {
    close()
  }
})

test('room-chat refuses a group that does not exist', async () => {
  const { compat, close } = setup()
  try {
    await assert.rejects(() => compat.rpc('room-chat', { roomId: 'ghost' }), (error) => {
      assert.equal(error.code, 'bot/not-found')
      assert.match(error.message, /no such group "ghost"/)
      return true
    })
  } finally {
    close()
  }
})

test('send to a group answers with the admin, and a mention picks one bot', async () => {
  const { data, compat, turns, close } = setup()
  try {
    assert.equal(await compat.rpc('send', { sessionId: 'room:main', text: 'Plan it' }), true)
    await compat.waitIdle()
    assert.deepEqual(turns.map((turn) => turn.bot), ['chief'])
    assert.equal(data.recentMessages('main', 1)[0].author, 'chief')

    assert.equal(await compat.rpc('send', { sessionId: 'room:main', text: '@coder please build it' }), true)
    await compat.waitIdle()
    assert.deepEqual(turns.map((turn) => turn.bot), ['chief', 'coder'])
    assert.equal(data.recentMessages('main', 1)[0].author, 'coder')
  } finally {
    close()
  }
})

test('all mode calls every member in order', async () => {
  const { data, compat, turns, close } = setup()
  try {
    data.setGroupReplyMode('main', 'all')
    assert.equal(await compat.rpc('send', { sessionId: 'room:main', text: 'Everyone' }), true)
    await compat.waitIdle()
    assert.deepEqual(turns.map((turn) => turn.bot), ['chief', 'coder'])
  } finally {
    close()
  }
})

test('send to one bot opens its own chat in the store', async () => {
  const { data, compat, turns, close } = setup()
  try {
    assert.equal(await compat.rpc('send', { sessionId: 'dm:coder', text: 'Hello coder' }), true)
    await compat.waitIdle()
    assert.equal(data.getGroup('dm-coder').adminBot, 'coder')
    assert.equal(data.listMembers('dm-coder').length, 1)
    assert.deepEqual(turns.map((turn) => [turn.group, turn.bot]), [['dm-coder', 'coder']])
    const rows = data.messageRows('dm-coder', { limit: 10 })
    assert.deepEqual(rows.map((row) => row.author), ['you:coder', 'coder'])
  } finally {
    close()
  }
})

test('the bot channel answers HTTP with ok, and a bad endpoint with a code', async () => {
  const { app, close } = setup()
  try {
    await withServer(app, async (base) => {
      const state = await fetch(`${base}/api/bot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: 'state', payload: {} }),
      })
      assert.equal(state.status, 200)
      const body = await state.json()
      assert.equal(body.ok, true)
      assert.equal(body.value.rooms[0].id, 'main')

      const bad = await fetch(`${base}/api/bot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: 'engine-settings-list', payload: {} }),
      })
      assert.equal(bad.status, 200)
      const error = await bad.json()
      assert.equal(error.ok, false)
      assert.equal(error.error.code, 'bot/not-found')
    })
  } finally {
    close()
  }
})

test('the live feed sends hello and then a room event when a reply lands', async () => {
  const { app, compat, close } = setup()
  try {
    await withServer(app, async (base) => {
      const control = new AbortController()
      const feed = await fetch(`${base}/api/bot/feed`, { signal: control.signal })
      assert.equal(feed.status, 200)
      const reader = feed.body.getReader()
      const decoder = new TextDecoder()
      let text = ''
      const next = async (needle) => {
        for (let i = 0; i < 40; i += 1) {
          if (text.includes(needle)) return
          const { value, done } = await reader.read()
          if (done) break
          text += decoder.decode(value, { stream: true })
        }
        throw new Error(`the feed never sent ${needle}: ${text}`)
      }
      await next('event: hello')
      await compat.rpc('send', { sessionId: 'room:main', text: 'Feed me' })
      await compat.waitIdle()
      await next('event: room')
      control.abort()
      await reader.cancel().catch(() => {})
    })
  } finally {
    close()
  }
})

test('the session follow opens with a snapshot of the bot chat', async () => {
  const { app, compat, data, close } = setup()
  try {
    data.createGroup({ name: 'dm-coder', adminBot: 'coder', replyMode: 'admin' })
    data.appendMessage('dm-coder', 'you:coder', 'Hi', 't1')
    data.appendMessage('dm-coder', 'coder', 'Hello there', 't1')
    await compat.waitIdle()

    await withServer(app, async (base) => {
      const control = new AbortController()
      const follow = await fetch(`${base}/api/bot/session?id=dm%3Acoder`, { signal: control.signal })
      assert.equal(follow.status, 200)
      const reader = follow.body.getReader()
      const decoder = new TextDecoder()
      let text = ''
      for (let i = 0; i < 20 && !text.includes('event: frame'); i += 1) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
      }
      control.abort()
      await reader.cancel().catch(() => {})
      assert.match(text, /"type":"snapshot"/)
      assert.match(text, /"type":"user\/message"/)
      assert.match(text, /"type":"assistant\/message"/)
      assert.match(text, /Hello there/)
    })
  } finally {
    close()
  }
})

test('state answers unchanged for the same revision, and full after a mutation', async () => {
  const { compat, close } = setup()
  try {
    const first = await compat.rpc('state', {})
    const same = await compat.rpc('state', { since: first.revision })
    assert.equal(same.revision, first.revision)
    assert.equal(same.unchanged, true)
    assert.equal(same.bots, undefined, 'an unchanged answer carries no roster')
    await compat.rpc('update-room', { id: 'main', mode: 'chain' })
    const after = await compat.rpc('state', { since: first.revision })
    assert.equal(after.rooms[0].mode, 'chain', 'the saved mode is in the full answer this window takes')
    assert.ok(after.revision > first.revision)
    const again = await compat.rpc('state', { since: after.revision })
    assert.equal(again.unchanged, true)
  } finally {
    close()
  }
})

test('create-bot, update-bot, create-room and update-room serve the window', async () => {
  const { data, compat, close } = setup()
  try {
    const bot = await compat.rpc('create-bot', { name: 'planner', instructions: 'Plan small steps.' })
    assert.equal(bot.id, 'planner')
    assert.equal(bot.sessionId, 'dm:planner')
    assert.equal(data.getBot('planner').instructions, 'Plan small steps.')
    assert.equal(bot.ownModel, null, 'an empty model follows FX_MODEL')
    await assert.rejects(() => compat.rpc('create-bot', { name: 'planner' }), (error) => {
      assert.equal(error.code, 'bot/refused')
      assert.match(error.message, /already exists/)
      return true
    })
    await assert.rejects(() => compat.rpc('create-bot', { name: ' ' }), /must not be empty/)
    const renamed = await compat.rpc('update-bot', { id: 'planner', name: 'scout', model: 'small-model' })
    assert.equal(renamed.id, 'scout')
    assert.equal(renamed.ownModel, 'small-model')
    assert.equal(data.getBot('planner'), null)
    const room = await compat.rpc('create-room', { members: ['scout', 'coder'], admin: 'scout' })
    assert.equal(room.admin, 'scout')
    assert.deepEqual(room.members, ['scout', 'coder'])
    assert.equal(room.mode, 'admin')
    assert.equal(room.id, 'scout-group', 'a derived name avoids the bot name')
    const again = await compat.rpc('create-room', { members: ['scout'], admin: 'scout' })
    assert.equal(again.id, 'scout-group-2', 'a derived name that is taken takes the next counter')
    const edited = await compat.rpc('update-room', { id: room.id, name: 'build', admin: 'coder' })
    assert.equal(edited.id, 'build')
    assert.equal(edited.admin, 'coder')
    const chained = await compat.rpc('update-room', { id: 'build', mode: 'chain' })
    assert.equal(chained.mode, 'chain')
    assert.equal(data.getGroup('build').replyMode, 'chain')
    const removed = await compat.rpc('update-room', { id: 'build', remove: ['scout'] })
    assert.deepEqual(removed.members, ['coder'])
  } finally {
    close()
  }
})
