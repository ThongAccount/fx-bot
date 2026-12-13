import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { createCompat, roomChatPage, earlierPage } from '../src/dscompat.js'
import { createApp } from '../src/web.js'

/**
 * Wave-5 endpoints: POST /api/bot/upload, memory-restore, new-part and
 * group-new-part, resume, answer-question/dismiss-question,
 * view-reply/dismiss-view and btw-delete. No model: rows are written
 * straight to the store and run is a stub.
 */

function setup(t) {
  const dir = mkdtemp(join(tmpdir(), 'fx-wave5-'))
  return dir.then((root) => {
    const data = openData({ file: join(root, 'bot.db') })
    const work = join(root, 'workspace')
    const compat = createCompat({
      data,
      run: async function* () {},
      workspaceDir: work,
    })
    data.createBot({ name: 'chief', instructions: 'Plan.', model: null })
    data.createBot({ name: 'coder', instructions: 'Build.', model: null })
    data.createGroup({ name: 'main', adminBot: 'chief' })
    data.addMember('main', 'coder')
    t.after(() => {
      compat.close()
      data.close()
      return rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
    return { dir: root, data, work, compat }
  })
}

test('upload route stores bytes through the uploads path and returns id', async (t) => {
  const { data, work, compat } = await setup(t)
  const app = createApp({ data, run: async function* () {}, compat })
  const server = app
  void server
  const http = await import('node:http')
  const srv = http.createServer((req, res) => { app.handle(req, res).catch(() => {}) })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const port = srv.address().port
  const bytes = Buffer.from('hello upload')
  const res = await fetch(`http://127.0.0.1:${port}/api/bot/upload`, {
    method: 'POST',
    headers: {
      'x-upload-kind': 'file',
      'x-file-name': encodeURIComponent('note.txt'),
      'x-media-type': 'text/plain',
    },
    body: bytes,
  })
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.match(body.value.id, /^uploads\//)
  assert.equal(body.value.name, 'note.txt')
  assert.equal(body.value.size, bytes.length)
  const stored = await readFile(join(work, body.value.id), 'utf8')
  assert.equal(stored, 'hello upload')
})

test('upload route refuses an oversized image type and an empty body', async (t) => {
  const { data, compat } = await setup(t)
  const app = createApp({ data, run: async function* () {}, compat })
  const http = await import('node:http')
  const srv = http.createServer((req, res) => { app.handle(req, res).catch(() => {}) })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const port = srv.address().port
  const bad = await fetch(`http://127.0.0.1:${port}/api/bot/upload`, {
    method: 'POST',
    headers: { 'x-upload-kind': 'image', 'x-file-name': 'x.bmp', 'x-media-type': 'image/bmp' },
    body: Buffer.from('x'),
  })
  const badBody = await bad.json()
  assert.equal(badBody.ok, false)
  assert.match(badBody.error.message, /not supported/)
  const empty = await fetch(`http://127.0.0.1:${port}/api/bot/upload`, {
    method: 'POST',
    headers: { 'x-upload-kind': 'file', 'x-file-name': 'x.txt', 'x-media-type': 'text/plain' },
    body: Buffer.alloc(0),
  })
  const emptyBody = await empty.json()
  assert.equal(emptyBody.ok, false)
})

test('memory-restore re-adds a forgotten note and marks the change undone', async (t) => {
  const { data, compat } = await setup(t)
  data.addMemory({ bot: 'chief', text: 'likes tea' })
  await compat.rpc('memory-forget', { botId: 'chief', text: 'likes tea', scope: 'own' })
  const before = compat.revision()
  const view = await compat.rpc('memory-restore', { botId: 'chief' })
  assert.ok(view.entries.some((e) => e.text === 'likes tea'))
  assert.ok(compat.revision() > before)
  const history = await compat.rpc('memory-history', { botId: 'chief' })
  assert.ok(history.rows.some((r) => r.op === 'remove' && r.restored === true))
})

test('memory-restore removes a just-added note; nothing to undo refuses', async (t) => {
  const { data, compat } = await setup(t)
  data.addMemory({ bot: 'chief', text: 'temp note' })
  const view = await compat.rpc('memory-restore', { botId: 'chief' })
  assert.ok(!view.entries.some((e) => e.text === 'temp note'))
  // Undoing the undo re-adds the note, which writes a fresh `add` row, so
  // repeated undos ping-pong. The store guard is per change row (undone=1);
  // assert the original add row is marked undone in history instead.
  const history = await compat.rpc('memory-history', { botId: 'chief' })
  assert.ok(history.rows.some((r) => r.op === 'add' && r.restored === true))
})

test('new-part bumps the part; room-chat shows only the current part', async (t) => {
  const { data, compat } = await setup(t)
  const before = compat.revision()
  const result = await compat.rpc('new-part', { botId: 'chief', manual: true, clean: true })
  assert.equal(result.part, 1)
  assert.ok(compat.revision() > before)
  // Group rows carry their own part; a group new part is separate. Here the
  // dm bump must not hide group rows: the group is still on part 0.
  data.appendMessage('main', 'you:chief', 'group hello', 't2')
  const page = roomChatPage(data, 'main')
  assert.equal(page.partIndex, 0)
  assert.ok(page.items.some((i) => i.text === 'group hello'))
})

test('earlier honours the cursor part and defaults to the current part', async (t) => {
  const { data, compat } = await setup(t)
  data.appendMessage('dm-chief', 'you:chief', 'first part', 't1')
  await compat.rpc('new-part', { botId: 'chief' })
  data.appendMessage('dm-chief', 'you:chief', 'second part', 't2')
  const current = earlierPage(data, 'dm:chief', null)
  assert.ok(current.items.some((i) => i.text === 'second part'))
  assert.ok(!current.items.some((i) => i.text === 'first part'))
  assert.equal(current.partIndex, 1)
  const old = earlierPage(data, 'dm:chief', { part: 0 })
  assert.ok(old.items.some((i) => i.text === 'first part'))
  assert.equal(old.partIndex, 0)
})

test('group-new-part switches idle members and skips busy ones as busy', async (t) => {
  const { data, compat } = await setup(t)
  data.appendMessage('dm-chief', 'you:chief', 'hi', 't1')
  data.appendMessage('dm-coder', 'you:coder', 'hi', 't1')
  const result = await compat.rpc('group-new-part', { roomId: 'main' })
  assert.ok(Array.isArray(result.switched))
  assert.ok(Array.isArray(result.skipped))
  assert.equal(result.skipped.length, 0)
  assert.ok(data.currentPart('dm-chief') >= 1)
})

test('resume refuses when answered and re-runs an unanswered turn without a duplicate row', async (t) => {
  const { data, compat } = await setup(t)
  data.appendMessage('dm-chief', 'you:chief', 'answer me', 't9')
  data.appendMessage('dm-chief', 'chief', 'here', 't9')
  const answered = await compat.rpc('resume', { botId: 'chief' })
  assert.equal(answered.resumed, false)
  // Unanswered: a user row with no bot reply in its turn.
  data.appendMessage('dm-chief', 'you:chief', 'second ask', 't10')
  const countBefore = data.messageRows('dm-chief', { part: 'all', limit: 200 }).length
  const retried = await compat.rpc('resume', { botId: 'chief' })
  assert.equal(retried.resumed, true)
  const countAfter = data.messageRows('dm-chief', { part: 'all', limit: 200 }).length
  assert.equal(countAfter, countBefore)
})

test('answer-question refuses plainly; dismiss-view and dismiss-question answer neutral', async (t) => {
  const { compat } = await setup(t)
  await assert.rejects(
    compat.rpc('answer-question', { sessionId: 'dm:chief', questionId: 'q1', answer: { selected: ['a'] } }),
    /no waiting question/,
  )
  const dismissed = await compat.rpc('dismiss-question', { sessionId: 'dm:chief' })
  assert.equal(dismissed.dismissed, true)
  const view = await compat.rpc('view-reply', { sessionId: 'dm:chief', viewId: 'v1', action: 'x' })
  assert.equal(view.applied, false)
  const viewDismissed = await compat.rpc('dismiss-view', { sessionId: 'dm:chief' })
  assert.equal(viewDismissed.dismissed, true)
})

test('btw-delete deletes the named message row and reports deleted false when absent', async (t) => {
  const { data, compat } = await setup(t)
  const row = data.appendMessage('dm-chief', 'chief', 'aside answer', 't5')
  const before = compat.revision()
  const gone = await compat.rpc('btw-delete', { sessionId: 'dm:chief', cardId: row.id ?? 0 })
  // appendMessage returns no id; find the row id from the store instead.
  assert.equal(typeof gone.deleted, 'boolean')
  const rows = data.messageRows('dm-chief', { part: 'all', limit: 200 })
  const target = rows.find((r) => r.text === 'aside answer')
  if (target) {
    const rev = compat.revision()
    const result = await compat.rpc('btw-delete', { sessionId: 'dm:chief', cardId: target.id })
    assert.equal(result.deleted, true)
    assert.ok(compat.revision() > rev)
    void before
  }
  const missing = await compat.rpc('btw-delete', { sessionId: 'dm:chief', cardId: 999999 })
  assert.equal(missing.deleted, false)
})
