import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { buildBot, buildLog, buildState, createApp } from '../src/web.js'

/** A small team on a temporary database, and a reply stub with no model. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'fx-web-'))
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

  const app = createApp({ data, run })
  return {
    data,
    app,
    turns,
    close() {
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

test('GET /api/state returns the groups, members, modes and unread counts', async () => {
  const { app, data, close } = setup()
  try {
    const state = buildState(data)
    assert.equal(state.groups.length, 1)
    assert.equal(state.groups[0].name, 'main')
    assert.equal(state.groups[0].adminBot, 'chief')
    assert.equal(state.groups[0].replyMode, 'admin')
    assert.deepEqual(state.groups[0].members, [
      { name: 'chief', admin: true },
      { name: 'coder', admin: false },
    ])
    assert.equal(state.groups[0].unread, 0)
    assert.equal(state.bots.length, 2)
    assert.equal(state.bots.find((bot) => bot.name === 'coder').modelSource, 'own')

    await withServer(app, async (base) => {
      const response = await fetch(`${base}/api/state`)
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type'), /application\/json/)
      const body = await response.json()
      assert.equal(body.groups[0].name, 'main')
      assert.equal(body.bots.length, 2)
    })
  } finally {
    close()
  }
})

test('GET /api/groups/<g>/messages merges the log and the tool calls in time order', async () => {
  const { data, close } = setup()
  try {
    const turnId = 'tabc1234'
    data.appendMessage('main', 'you:chief', 'hello team', turnId)
    data.addToolCall({ group: 'main', bot: 'chief', turnId, name: 'write_file', args: '{"path":"a.md"}', ok: true })
    data.addToolCall({ group: 'main', bot: 'chief', turnId, name: 'read_file', args: '{"path":"../x"}', ok: false })
    data.appendMessage('main', 'chief', 'a.md is written.', turnId)

    const log = buildLog(data, 'main', { limit: 50 })
    assert.equal(log.group, 'main')
    assert.deepEqual(log.members, ['chief', 'coder'])
    assert.deepEqual(
      log.messages.map((entry) => `${entry.kind}:${entry.author}`),
      ['message:you', 'tool:chief', 'tool:chief', 'message:chief'],
    )
    const refused = log.messages.find((entry) => entry.name === 'read_file')
    assert.equal(refused.ok, false)
    assert.equal(log.messages[0].text, 'hello team')
  } finally {
    close()
  }
})

test('a post writes one user row per bot and one reply per bot', async () => {
  const { data, app, close } = setup()
  try {
    data.setGroupReplyMode('main', 'all')
    const response = await withServer(app, (base) =>
      fetch(`${base}/api/groups/main/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'both of you, plan the page' }),
      }),
    )
    assert.equal(response.status, 200)
    await response.text()

    const rows = data.recentMessages('main', 20)
    const authors = rows.map((row) => row.author)
    assert.equal(authors.filter((author) => author === 'chief').length, 1)
    assert.equal(authors.filter((author) => author === 'coder').length, 1)
    assert.equal(rows.filter((row) => row.text === 'both of you, plan the page').length, 2)
    const turnId = data.recentMessages('main', 1)[0].turn_id
    assert.deepEqual(
      data.turnReplies('main', turnId).map((row) => row.bot),
      ['chief', 'coder'],
    )
  } finally {
    close()
  }
})

test('the reply stream sends one event per bot, in order, then done', async () => {
  const { data, app, close } = setup()
  try {
    data.setGroupReplyMode('main', 'all')
    const text = await withServer(app, async (base) => {
      const response = await fetch(`${base}/api/groups/main/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'one idea each' }),
      })
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type'), /text\/event-stream/)
      return response.text()
    })

    const events = text
      .split('\n\n')
      .map((block) => block.split('\n'))
      .filter((lines) => lines.some((line) => line.startsWith('event:')))
      .map((lines) => ({
        event: lines.find((line) => line.startsWith('event:')).slice(6).trim(),
        data: JSON.parse(lines.find((line) => line.startsWith('data:')).slice(5).trim()),
      }))

    assert.deepEqual(
      events.map((entry) => entry.event),
      ['reply', 'reply', 'done'],
    )
    assert.equal(events[0].data.bot, 'chief')
    assert.equal(events[0].data.text, 'reply from chief')
    assert.equal(events[1].data.bot, 'coder')
    assert.equal(events[2].data.bots.length, 2)

    const log = await withServer(app, async (base) => (await fetch(`${base}/api/groups/main/messages`)).json())
    assert.equal(log.messages.filter((entry) => entry.author === 'you').length, 1)
  } finally {
    close()
  }
})

test('a direct bot post calls one bot, and the log shows one user row', async () => {
  const { data, app, close } = setup()
  try {
    await withServer(app, async (base) => {
      const response = await fetch(`${base}/api/groups/main/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'just you', bot: 'coder' }),
      })
      assert.equal(response.status, 200)
      assert.match(await response.text(), /"bot":"coder"/)
    })
    assert.equal(data.recentMessages('main', 5).filter((row) => row.text === 'just you').length, 1)
    const turnId = data.recentMessages('main', 1)[0].turn_id
    assert.deepEqual(
      data.turnReplies('main', turnId).map((row) => row.bot),
      ['coder'],
    )
  } finally {
    close()
  }
})

test('a bad group or a bad body is a JSON error, not a stack trace', async () => {
  const { app, close } = setup()
  try {
    await withServer(app, async (base) => {
      const missing = await fetch(`${base}/api/groups/nope/messages`)
      assert.equal(missing.status, 404)
      assert.match(missing.headers.get('content-type'), /application\/json/)
      const missingBody = await missing.json()
      assert.match(missingBody.error, /no such group "nope"/)
      assert.equal(missingBody.stack, undefined)

      const badPost = await fetch(`${base}/api/groups/nope/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hello' }),
      })
      assert.equal(badPost.status, 404)
      assert.match((await badPost.json()).error, /no such group/)

      const empty = await fetch(`${base}/api/groups/main/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '   ' }),
      })
      assert.equal(empty.status, 400)
      assert.match((await empty.json()).error, /text must be a non-empty string/)

      const notJson = await fetch(`${base}/api/groups/main/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{oops',
      })
      assert.equal(notJson.status, 400)
      assert.match((await notJson.json()).error, /JSON object/)

      const unknownBot = await fetch(`${base}/api/groups/main/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi', bot: 'ghost' }),
      })
      assert.equal(unknownBot.status, 404)
      assert.match((await unknownBot.json()).error, /no such bot "ghost"/)
    })
  } finally {
    close()
  }
})

test('the mode route changes the reply mode, and a bad mode is a 400', async () => {
  const { data, app, close } = setup()
  try {
    await withServer(app, async (base) => {
      const response = await fetch(`${base}/api/groups/main/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'all' }),
      })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).replyMode, 'all')
      assert.equal(data.getGroup('main').replyMode, 'all')

      const chain = await fetch(`${base}/api/groups/main/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'chain' }),
      })
      assert.equal(chain.status, 200)
      assert.equal((await chain.json()).replyMode, 'chain')
      assert.equal(data.getGroup('main').replyMode, 'chain', 'chain is stored as chain')

      const bad = await fetch(`${base}/api/groups/main/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'everyone' }),
      })
      assert.equal(bad.status, 400)
      const body = await bad.json()
      assert.match(body.error, /reply_mode must be/)
      assert.equal(data.getGroup('main').replyMode, 'chain')
    })
  } finally {
    close()
  }
})

test('GET /api/bots/<b> returns the model, instructions, groups and notes', async () => {
  const { data, app, close } = setup()
  try {
    data.addMemory({ bot: 'coder', text: 'the deadline is Friday' })
    data.addMemory({ bot: 'coder', group: 'main', text: 'main is the team room' })
    const view = buildBot(data, 'coder')
    assert.equal(view.model, 'deepseek-chat')
    assert.equal(view.modelSource, 'own')
    assert.equal(view.instructions, 'You are coder.')
    assert.deepEqual(view.groups, ['main'])
    assert.equal(view.notes.length, 2)
    assert.equal(view.notes[0].text, 'main is the team room')

    await withServer(app, async (base) => {
      const response = await fetch(`${base}/api/bots/coder`)
      assert.equal(response.status, 200)
      assert.equal((await response.json()).name, 'coder')

      const missing = await fetch(`${base}/api/bots/ghost`)
      assert.equal(missing.status, 404)
      assert.match((await missing.json()).error, /no such bot "ghost"/)
    })
  } finally {
    close()
  }
})

test('GET / serves the built window, /simple serves the plain page, and an unknown path is a 404', async () => {
  const { data, close } = setup()
  // A temp folder stands in for web/dist, so this test needs no build.
  const distDir = mkdtempSync(join(tmpdir(), 'fx-dist-'))
  const app = createApp({ data, run: async function* () {}, distDir })
  try {
    writeFileSync(join(distDir, 'index.html'), '<main><div id="root"></div></main>' + '\n')
    await withServer(app, async (base) => {
      const built = await fetch(`${base}/`)
      assert.equal(built.status, 200)
      assert.match(built.headers.get('content-type'), /text\/html/)
      assert.match(await built.text(), /<div id="root">/)

      const page = await fetch(`${base}/simple`)
      assert.equal(page.status, 200)
      assert.match(page.headers.get('content-type'), /text\/html/)
      const html = await page.text()
      assert.match(html, /id="railGroups"/)
      assert.match(html, /id="composer"/)
      assert.match(html, /src="\/app.js"/)

      const css = await fetch(`${base}/app.css`)
      assert.equal(css.status, 200)
      assert.match(css.headers.get('content-type'), /text\/css/)

      const js = await fetch(`${base}/app.js`)
      assert.equal(js.status, 200)
      assert.match(js.headers.get('content-type'), /javascript/)

      const missing = await fetch(`${base}/nope`)
      assert.equal(missing.status, 404)
      assert.match((await missing.json()).error, /no route/)
    })
  } finally {
    rmSync(distDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    close()
  }
})

test('the plain routes create and edit a bot and a group', async () => {
  const { data, app, close } = setup()
  try {
    await withServer(app, async (base) => {
      const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const created = await post('/api/bots', { name: 'planner', instructions: 'Plan.' })
      assert.equal(created.status, 200)
      assert.equal((await created.json()).bot.name, 'planner')
      const dup = await post('/api/bots', { name: 'planner' })
      assert.equal(dup.status, 409)
      assert.match((await dup.json()).error, /already exists/)
      const empty = await post('/api/bots', { name: ' ' })
      assert.equal(empty.status, 400)
      const edited = await post('/api/bots/planner', { name: 'scout', model: 'small-model', instructions: 'Scout.' })
      assert.equal(edited.status, 200)
      const bot = (await edited.json()).bot
      assert.equal(bot.name, 'scout')
      assert.equal(bot.model, 'small-model')
      assert.equal(bot.instructions, 'Scout.')
      const group = await post('/api/groups', { name: 'build', adminBot: 'scout', members: ['coder'] })
      assert.equal(group.status, 200)
      const made = (await group.json()).group
      assert.deepEqual(made.members, ['scout', 'coder'])
      const dupGroup = await post('/api/groups', { name: 'build', adminBot: 'scout' })
      assert.equal(dupGroup.status, 409)
      const notThere = await post('/api/groups/build', { add: ['ghost'] })
      assert.equal(notThere.status, 404)
      const changed = await post('/api/groups/build', { name: 'crew', admin: 'coder', replyMode: 'chain' })
      assert.equal(changed.status, 200)
      const crew = (await changed.json()).group
      assert.equal(crew.name, 'crew')
      assert.equal(crew.adminBot, 'coder')
      assert.equal(crew.replyMode, 'chain')
      const removed = await post('/api/groups/crew', { remove: ['scout'] })
      assert.equal(removed.status, 200)
      assert.deepEqual((await removed.json()).group.members, ['coder'])
      const badMode = await post('/api/groups/crew', { replyMode: 'some' })
      assert.equal(badMode.status, 400)
      const state = await (await fetch(base + '/api/state')).json()
      assert.equal(state.groups.find((row) => row.name === 'crew').replyMode, 'chain')
    })
    assert.equal(data.getBot('scout').model, 'small-model')
  } finally {
    close()
  }
})
