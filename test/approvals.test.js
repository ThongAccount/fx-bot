import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { makeTools } from '../src/tools.js'
import { createApprovals, approvalText } from '../src/approvals.js'
import { createCompat } from '../src/dscompat.js'

const rmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }

function fakeContext(bot, group = 'main') {
  return {
    signal: new AbortController().signal,
    executionId: 'exec_1',
    sessionId: 'wrun_test',
    context: { group, bot, turnId: 'turn-1' },
  }
}

async function setup(t, approvalWait) {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-approvals-'))
  const file = join(dir, 'bot', 'bot.db')
  const data = openData({ file })
  t.after(() => data.close())
  t.after(() => rm(dir, rmOptions))
  data.createBot({ name: 'chief', instructions: 'Plan the work.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  const workDir = join(dir, 'workspace')
  await mkdir(workDir, { recursive: true })
  const approvals = createApprovals({ data, wait: approvalWait })
  const tools = makeTools({ data, workDir, askApproval: (a) => approvals.ask(a) })
  const byName = (name) => tools.find((tool) => tool.name === name)
  return { dir, file, data, workDir, tools, byName }
}

test('pending approval is created, and allow runs the tool', async (t) => {
  let seen = null
  const { byName, data, workDir } = await setup(t, async (approval) => {
    seen = approval
    assert.equal(data.pendingApprovals().length, 1, 'the ask waits in the store')
    return true
  })
  const result = JSON.parse(await byName('write_file').execute({ path: 'notes.txt', content: 'hello' }, fakeContext('chief')))
  assert.equal(result.ok, true)
  assert.equal(seen.name, 'write_file')
  assert.equal(seen.bot, 'chief')
  assert.equal(seen.group, 'main')
  assert.equal(await readFile(join(workDir, 'notes.txt'), 'utf8'), 'hello')
  assert.equal(data.pendingApprovals().length, 0, 'an answered ask leaves the pending list')
  assert.equal(data.getApproval(seen.id).status, 'allowed')
})

test('deny refuses without running the tool', async (t) => {
  const { byName, data, workDir } = await setup(t, async () => false)
  const result = JSON.parse(await byName('write_file').execute({ path: 'notes.txt', content: 'hello' }, fakeContext('chief')))
  assert.equal(result.ok, false)
  assert.match(result.error, /refused/)
  await assert.rejects(access(join(workDir, 'notes.txt')), /ENOENT/)
  assert.equal(data.pendingApprovals().length, 0)

  const note = JSON.parse(await byName('remember').execute({ text: 'secret' }, fakeContext('chief')))
  assert.equal(note.ok, false)
  assert.equal(data.searchMemories({ bot: 'chief', group: null, query: 'secret', limit: 5 }).length, 0)
})

test('a writer with no asker is refused, never silently allowed', async (t) => {
  const { byName, workDir } = await setup(t, null)
  const result = JSON.parse(await byName('write_file').execute({ path: 'notes.txt', content: 'hello' }, fakeContext('chief')))
  assert.equal(result.ok, false)
  assert.match(result.error, /refused/)
  await assert.rejects(access(join(workDir, 'notes.txt')), /ENOENT/)
})

test('manage_bot and manage_group list reads skip the ask, writes do not', async (t) => {
  let asks = 0
  const { byName } = await setup(t, async () => { asks += 1; return true })
  const list = JSON.parse(await byName('manage_bot').execute({ action: 'list' }, fakeContext('chief')))
  assert.equal(list.ok, true)
  assert.equal(asks, 0)
  const created = JSON.parse(await byName('manage_bot').execute({ action: 'create', name: 'planner', instructions: 'Plan.' }, fakeContext('chief')))
  assert.equal(created.ok, true)
  assert.equal(asks, 1)
})

test('a reload keeps the pending approval, and the same ask is answered once', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-approvals-'))
  t.after(() => rm(dir, rmOptions))
  const file = join(dir, 'bot.db')
  const first = openData({ file })
  first.createBot({ name: 'chief', instructions: 'Plan.' })
  first.createGroup({ name: 'main', adminBot: 'chief' })
  const row = first.createApproval({
    group: 'main', bot: 'chief', turnId: 'turn-1', name: 'write_file',
    args: JSON.stringify({ path: 'notes.txt', content: 'hello' }),
  })
  first.close()

  // Reopen the same store, as a window reload would: the ask is still there.
  const reopened = openData({ file })
  t.after(() => reopened.close())
  const pending = reopened.pendingApprovals()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].id, row.id)
  const decided = reopened.decideApproval(row.id, 'allowed')
  assert.equal(decided.status, 'allowed')
  assert.equal(reopened.decideApproval(row.id, 'denied'), null, 'a decided ask cannot be answered again')
  assert.equal(reopened.pendingApprovals().length, 0)
})

test('approval text is short and readable', () => {
  assert.match(approvalText('write_file', JSON.stringify({ path: 'a/b.txt', content: 'hello' })), /a\/b\.txt/)
  assert.match(approvalText('write_file', JSON.stringify({ path: 'a.txt', content: 'x'.repeat(500) })), /…$/)
  assert.match(approvalText('remember', JSON.stringify({ text: 'use tabs' })), /^use tabs$/)
})

test('the window state carries pending approvals, and approval-answer decides one', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-approvals-'))
  t.after(() => rm(dir, rmOptions))
  const data = openData({ file: join(dir, 'bot.db') })
  t.after(() => data.close())
  data.createBot({ name: 'chief', instructions: 'Plan.' })
  data.createGroup({ name: 'main', adminBot: 'chief' })

  const approvals = createApprovals({ data })
  approvals.setWait((approval) => approvals.waitForAnswer(approval))
  const run = async function* () {}
  const compat = createCompat({ data, run, approvals })
  t.after(() => compat.close())

  const pending = data.createApproval({
    group: 'main', bot: 'chief', turnId: 'turn-1', name: 'write_file',
    args: JSON.stringify({ path: 'notes.txt', content: 'hello' }),
  })
  const asked = approvals.ask(pending)
  const state = await compat.rpc('state', {})
  assert.equal(state.work.approvals.length, 1)
  assert.equal(state.work.approvals[0].id, pending.id)
  assert.equal(state.work.approvals[0].roomId, 'room:main')
  assert.equal(state.work.approvals[0].botId, 'bot:chief')
  assert.match(state.work.approvals[0].detail.text, /notes\.txt/)

  assert.equal(await compat.rpc('approval-answer', { id: pending.id, choice: 'allow' }), true)
  assert.equal(await asked, true)
  const after = await compat.rpc('state', {})
  assert.equal(after.work.approvals.length, 0)
  await assert.rejects(() => compat.rpc('approval-answer', { id: pending.id, choice: 'allow' }), /no pending approval/)
})
