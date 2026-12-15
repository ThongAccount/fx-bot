import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { createCompat } from '../src/dscompat.js'

/**
 * Wave-4 endpoints: session-page, stage-file/stage-image, exchange and
 * exchange-text, memory-forget/memory-pin/memory-history, and
 * workspace-changes. No model: rows are written straight to the store.
 */

function setup(t) {
  const dir = mkdtemp(join(tmpdir(), 'fx-wave4-'))
  return dir.then((root) => {
    const data = openData({ file: join(root, 'bot.db') })
    const work = join(root, 'workspace')
    const compat = createCompat({ data, run: async function* () {}, workspaceDir: work })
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

test('session-page returns one bot session as records with hasMore', async (t) => {
  const { data, compat } = await setup(t)
  data.appendMessage('dm-chief', 'you:chief', 'hi', 't1')
  data.appendMessage('dm-chief', 'chief', 'hello back', 't1')
  data.addToolCall({ group: 'dm-chief', bot: 'chief', turnId: 't1', name: 'write_file', args: JSON.stringify({ path: 'a.txt' }), ok: true })

  const page = await compat.rpc('session-page', { sessionId: 'dm:chief', maxMessages: 10 })
  assert.equal(page.hasMore, false)
  assert.ok(page.records.length > 0)
  const types = page.records.map((r) => r.event.type)
  assert.ok(types.includes('turn/start'))
  assert.ok(types.includes('user/message'))
  assert.ok(types.includes('assistant/message'))
  assert.equal(page.turns, 1)

  const empty = await compat.rpc('session-page', { sessionId: 'dm:coder' })
  assert.deepEqual(empty.records, [])
  assert.equal(empty.hasMore, false)

  await assert.rejects(() => compat.rpc('session-page', { sessionId: 'dm:ghost' }), /no such bot/)
  await assert.rejects(() => compat.rpc('session-page', {}), /unknown session/)
})

test('session-page groupActivity returns rows and a status', async (t) => {
  const { data, compat } = await setup(t)
  data.appendMessage('main', 'coder', 'did the build', 't9')
  data.addToolCall({ group: 'main', bot: 'coder', turnId: 't9', name: 'write_file', args: JSON.stringify({ path: 'b.txt' }), ok: true })

  const snap = await compat.rpc('session-page', { groupActivity: { roomId: 'main', botId: 'coder' } })
  assert.equal(snap.status, 'done')
  assert.ok(Array.isArray(snap.rows))
  assert.ok(snap.rows.some((r) => r.kind === 'text'))
  assert.ok(snap.rows.some((r) => r.kind === 'tool' && r.name === 'write_file'))
  assert.deepEqual(snap.approvalIds, [])

  await assert.rejects(
    () => compat.rpc('session-page', { groupActivity: { roomId: 'nope', botId: 'coder' } }),
    /no such group/,
  )
})

test('stage-file and stage-image copy bytes into uploads and return the id', async (t) => {
  const { compat, work } = await setup(t)
  const bytes = Buffer.from('hello attachment')
  const staged = await compat.rpc('stage-file', { name: 'notes.txt', data: bytes.toString('base64'), mediaType: 'text/plain' })
  assert.equal(staged.name, 'notes.txt')
  assert.equal(staged.size, bytes.length)
  assert.ok(staged.id.startsWith('uploads/'))
  assert.equal(await readFile(join(work, staged.id), 'utf8'), 'hello attachment')

  const img = await compat.rpc('stage-image', { mediaType: 'image/png', data: bytes.toString('base64'), name: 'pic.png' })
  assert.equal(img.name, 'pic.png')
  assert.equal(img.mediaType, 'image/png')

  await assert.rejects(
    () => compat.rpc('stage-image', { mediaType: 'text/plain', data: bytes.toString('base64') }),
    /not supported/,
  )
  await assert.rejects(
    () => compat.rpc('stage-file', { name: 'x.txt', data: '' }),
    /must not be empty/,
  )
  const big = Buffer.alloc(16 * 1024 * 1024 + 1, 65).toString('base64')
  await assert.rejects(
    () => compat.rpc('stage-file', { name: 'big.bin', data: big }),
    /too large/,
  )
})

test('send with a staged id keeps the text; an unknown staged id is refused', async (t) => {
  const { compat } = await setup(t)
  const staged = await compat.rpc('stage-file', { name: 'doc.txt', data: Buffer.from('body').toString('base64') })
  assert.equal(await compat.rpc('send', { sessionId: 'room:main', text: 'see attached', files: [staged.id] }), true)
  await assert.rejects(
    () => compat.rpc('send', { sessionId: 'room:main', text: 'hi', files: ['uploads/missing.txt'] }),
    /not on disk/,
  )
})

test('exchange reads both bots rows from shared groups; exchange-text reads one whole', async (t) => {
  const { data, compat } = await setup(t)
  data.appendMessage('main', 'chief', 'chief said this', 'e1')
  data.appendMessage('main', 'coder', 'coder replied', 'e1')
  data.appendMessage('main', 'you:chief', 'user text', 'e1')

  const entries = await compat.rpc('exchange', { a: 'chief', b: 'coder' })
  assert.equal(entries.length, 2)
  assert.equal(entries[0].from, 'bot:chief')
  assert.equal(entries[0].to, 'bot:coder')
  assert.equal(entries[1].from, 'bot:coder')

  const whole = await compat.rpc('exchange-text', { id: entries[0].id, a: 'chief', b: 'coder' })
  assert.equal(whole.text, 'chief said this')
  assert.equal(whole.whole, true)

  assert.deepEqual(await compat.rpc('exchange', { a: 'chief', b: 'chief' }), [])
  assert.equal(await compat.rpc('exchange-text', { id: 99999, a: 'chief', b: 'coder' }), undefined)
  await assert.rejects(() => compat.rpc('exchange', { a: 'chief' }), /both bots/)
})

test('memory-pin sets the flag and memory-view reads it back', async (t) => {
  const { data, compat } = await setup(t)
  data.addMemory({ bot: 'coder', text: 'deploy on friday' })

  const before = await compat.rpc('memory-view', { botId: 'coder' })
  assert.equal(before.entries.find((e) => e.text === 'deploy on friday').pinned, false)

  const rev0 = (await compat.rpc('state', {})).revision
  const view = await compat.rpc('memory-pin', { botId: 'coder', scope: 'own', topic: null, text: 'deploy on friday', pin: true })
  assert.equal(view.entries.find((e) => e.text === 'deploy on friday').pinned, true)
  const rev1 = (await compat.rpc('state', { since: rev0 })).revision
  assert.ok(rev1 > rev0, 'pin bumps the revision')

  const off = await compat.rpc('memory-pin', { botId: 'coder', scope: 'own', topic: null, text: 'deploy on friday', pin: false })
  assert.equal(off.entries.find((e) => e.text === 'deploy on friday').pinned, false)

  await assert.rejects(
    () => compat.rpc('memory-pin', { botId: 'coder', scope: 'own', text: 'no such note', pin: true }),
    /no such note/,
  )
})

test('memory-forget deletes the picked note and history records the change', async (t) => {
  const { data, compat } = await setup(t)
  data.addMemory({ bot: 'coder', text: 'temporary note' })

  const hist0 = await compat.rpc('memory-history', { botId: 'coder' })
  assert.ok(hist0.rows.length >= 1)
  assert.equal(hist0.rows[0].op, 'add')
  assert.equal(hist0.rows[0].text, 'temporary note')

  const rev0 = (await compat.rpc('state', {})).revision
  const view = await compat.rpc('memory-forget', { botId: 'coder', scope: 'own', topic: null, text: 'temporary note' })
  assert.equal(view.entries.some((e) => e.text === 'temporary note'), false)
  const rev1 = (await compat.rpc('state', { since: rev0 })).revision
  assert.ok(rev1 > rev0, 'forget bumps the revision')

  const hist = await compat.rpc('memory-history', { botId: 'coder' })
  assert.equal(hist.rows[0].op, 'remove')
  assert.equal(hist.rows[0].text, 'temporary note')
  assert.equal(hist.rows[0].by, 'user')

  const older = await compat.rpc('memory-history', { botId: 'coder', before: hist.rows[0].id })
  assert.ok(older.rows.every((r) => r.id < hist.rows[0].id))

  await assert.rejects(
    () => compat.rpc('memory-forget', { botId: 'coder', scope: 'own', text: 'temporary note' }),
    /no such note/,
  )
  await assert.rejects(() => compat.rpc('memory-history', { botId: 'ghost' }), /no such bot/)
})

test('workspace-changes lists files the turn wrote, with a text hunk on request', async (t) => {
  const { data, compat, work } = await setup(t)
  await mkdir(work, { recursive: true })
  await writeFile(join(work, 'out.txt'), 'line one\nline two\n')
  data.appendMessage('main', 'coder', 'wrote it', 'w1')
  const row = data.messageRows('main', { limit: 1 }).at(-1)
  data.addToolCall({ group: 'main', bot: 'coder', turnId: 'w1', name: 'write_file', args: JSON.stringify({ path: 'out.txt', content: 'line one\nline two\n' }), ok: true })

  const summary = await compat.rpc('workspace-changes', { sessionId: 'room:main', seq: row.id })
  assert.equal(summary.total, 1)
  assert.equal(summary.files[0].path, 'out.txt')
  assert.equal(summary.files[0].exists, true)

  const diff = await compat.rpc('workspace-changes', { sessionId: 'room:main', seq: row.id, index: 0 })
  assert.equal(diff.kind, 'text')
  assert.equal(diff.coarse, true)
  assert.ok(diff.hunks[0].lines.some((line) => line.includes('line one')))

  const empty = await compat.rpc('workspace-changes', { sessionId: 'room:main', seq: 99999 })
  assert.equal(empty.total, 0)
  assert.deepEqual(empty.files, [])

  await assert.rejects(
    () => compat.rpc('workspace-changes', { sessionId: 'room:main', seq: row.id, index: 9 }),
    /no longer available/,
  )
})

test('state carries the staging limits the composer reads', async (t) => {
  const { compat } = await setup(t)
  const state = await compat.rpc('state', {})
  assert.equal(state.imageLimits.maxFileBytes, 16 * 1024 * 1024)
  assert.equal(state.imageLimits.maxBatchBytes, 64 * 1024 * 1024)
  assert.ok(state.imageLimits.mediaTypes.includes('image/png'))
})

test('memory-restore undoes the picked history change by id, not just the newest', async (t) => {
  const { data, compat } = await setup(t)
  data.addMemory({ bot: 'coder', text: 'first note' })
  data.addMemory({ bot: 'coder', text: 'second note' })
  const hist = await compat.rpc('memory-history', { botId: 'coder' })
  assert.equal(hist.rows[0].text, 'second note')
  const firstChange = hist.rows.find((row) => row.text === 'first note')
  assert.ok(firstChange)
  const view = await compat.rpc('memory-restore', { botId: 'coder', id: firstChange.id })
  assert.equal(view.entries.some((entry) => entry.text === 'first note'), false)
  assert.equal(view.entries.some((entry) => entry.text === 'second note'), true)
  const after = await compat.rpc('memory-history', { botId: 'coder' })
  assert.equal(after.rows.find((row) => row.id === firstChange.id).restored, true)
  assert.equal(after.rows.find((row) => row.text === 'second note').restored, false)
  await assert.rejects(() => compat.rpc('memory-restore', { botId: 'coder', id: firstChange.id }), /no memory change to undo/)
})

test('memory-view orders pinned notes first and builds the summary from them', async (t) => {
  const { data, compat } = await setup(t)
  data.addMemory({ bot: 'coder', text: 'older note' })
  data.addMemory({ bot: 'coder', text: 'kept note' })
  await compat.rpc('memory-pin', { botId: 'coder', scope: 'own', text: 'kept note', pin: true })
  const view = await compat.rpc('memory-view', { botId: 'coder' })
  assert.equal(view.entries[0].text, 'kept note')
  assert.equal(view.entries[0].pinned, true)
  assert.match(view.summary.text, /Pinned:\*\* kept note|kept note/)
  assert.match(view.summary.text, /older note/)
})
