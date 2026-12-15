import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { makeTools } from '../src/tools.js'
import { createApprovals, approvalCard } from '../src/approvals.js'
import { createCompat } from '../src/dscompat.js'
import { listPermissions, setPermission } from '../src/manage.js'

/**
 * Wave-3 tool permissions: default ask, group/bot allow skips the ask,
 * bot-over-group precedence, deny refuses without waiting, the card's
 * `always` answer writes a rule, revision bumps, delete/rename cleanup,
 * and an allow rule still records the tool call.
 *
 * No model: the writer is `write_file` with a fake turn context, the same
 * gated stub the approvals tests use.
 */

const rmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }

function fakeContext(bot, group = 'main') {
  return {
    signal: new AbortController().signal,
    executionId: 'exec_wave3',
    sessionId: 'wrun_wave3',
    context: { group, bot, turnId: 'turn-wave3' },
  }
}

async function setup(t, approvalWait) {
  const dir = await mkdtemp(join(tmpdir(), 'fx-wave3-'))
  const data = openData({ file: join(dir, 'bot.db') })
  t.after(() => data.close())
  t.after(() => rm(dir, rmOptions))
  data.createBot({ name: 'chief', instructions: 'Plan.', model: null })
  data.createBot({ name: 'coder', instructions: 'Build.', model: null })
  data.createGroup({ name: 'main', adminBot: 'chief' })
  data.addMember('main', 'coder')
  const workDir = join(dir, 'workspace')
  await mkdir(workDir, { recursive: true })
  const approvals = createApprovals({ data, wait: approvalWait })
  const tools = makeTools({ data, workDir, askApproval: (a) => approvals.ask(a) })
  const compat = createCompat({ data, run: async function* () {}, approvals, workspaceDir: workDir })
  t.after(() => compat.close())
  const byName = (name) => tools.find((tool) => tool.name === name)
  return { dir, data, workDir, tools, approvals, compat, byName }
}

function writeInput(path = 'notes.txt', content = 'hello') {
  return { path, content }
}

test('default is ask: a writer with no rule creates a pending approval', async (t) => {
  let asks = 0
  const { byName, data } = await setup(t, async () => { asks += 1; return true })
  assert.equal(data.permissionEffect('main', 'chief', 'write_file'), 'ask')
  const result = JSON.parse(await byName('write_file').execute(writeInput(), fakeContext('chief')))
  assert.equal(result.ok, true)
  assert.equal(asks, 1)
  assert.equal(data.pendingApprovals().length, 0)
})

test('group allow skips the ask and still records the tool call', async (t) => {
  let asks = 0
  const { byName, data, workDir } = await setup(t, async () => { asks += 1; return true })
  data.setPermission({ scope: 'group', group: 'main', tool: 'write_file', effect: 'allow' })
  const result = JSON.parse(await byName('write_file').execute(writeInput(), fakeContext('chief')))
  assert.equal(result.ok, true)
  assert.equal(asks, 0, 'no ask was made')
  assert.equal(data.pendingApprovals().length, 0)
  assert.equal(await readFile(join(workDir, 'notes.txt'), 'utf8'), 'hello')
  const calls = data.toolCallsForTurn('main', 'turn-wave3').filter((c) => c.name === 'write_file')
  assert.equal(calls.length, 1, 'the allowed call is still recorded')
  assert.equal(calls[0].ok, true)
})

test('bot allow overrides a group ask; bot deny refuses without waiting', async (t) => {
  let asks = 0
  const { byName, data, workDir } = await setup(t, async () => { asks += 1; return true })
  data.setPermission({ scope: 'group', group: 'main', tool: 'write_file', effect: 'ask' })
  data.setPermission({ scope: 'bot', group: 'main', bot: 'chief', tool: 'write_file', effect: 'allow' })
  assert.equal(data.permissionEffect('main', 'chief', 'write_file'), 'allow')
  assert.equal(data.permissionEffect('main', 'coder', 'write_file'), 'ask')
  const ok = JSON.parse(await byName('write_file').execute(writeInput(), fakeContext('chief')))
  assert.equal(ok.ok, true)
  assert.equal(asks, 0)

  // A bot deny wins over the group ask and never reaches the waiter.
  data.setPermission({ scope: 'bot', group: 'main', bot: 'chief', tool: 'write_file', effect: 'deny' })
  const denied = JSON.parse(await byName('write_file').execute(writeInput('other.txt'), fakeContext('chief')))
  assert.equal(denied.ok, false)
  assert.match(denied.error, /refused write_file/)
  assert.equal(asks, 0, 'deny never waited for an answer')
  await assert.rejects(access(join(workDir, 'other.txt')), /ENOENT/)
})

test("the card's always answer writes a bot rule and runs the tool", async (t) => {
  const { byName, data, workDir, approvals, compat } = await setup(t, null)
  approvals.setWait((a) => approvals.waitForAnswer(a))

  // The pending ask carries the flag the card gates its third button on.
  const pending = data.createApproval({
    group: 'main', bot: 'chief', turnId: 'turn-wave3', name: 'write_file',
    args: JSON.stringify(writeInput()),
  })
  const card = approvalCard(data.getApproval(pending.id))
  assert.ok(card.alwaysAllow, 'the card shows Always allow')

  const asked = approvals.ask(data.getApproval(pending.id))
  await compat.rpc('approval-answer', { id: pending.id, choice: 'always' })
  assert.equal(await asked, true, 'always answers the pending ask as allow')
  assert.equal(data.getApproval(pending.id).status, 'allowed')
  assert.equal(data.permissionEffect('main', 'chief', 'write_file'), 'allow')
  assert.deepEqual(
    data.permissionsForBot('chief').map((r) => [r.scope, r.group, r.bot, r.tool, r.effect]),
    [['bot', 'main', 'chief', 'write_file', 'allow']],
  )

  // The same tool now runs with no ask at all.
  const result = JSON.parse(await byName('write_file').execute(writeInput(), fakeContext('chief')))
  assert.equal(result.ok, true)
  assert.equal(await readFile(join(workDir, 'notes.txt'), 'utf8'), 'hello')
})

test('capability endpoints write the rules and bump the revision', async (t) => {
  const { data, compat } = await setup(t, null)
  const state0 = await compat.rpc('state', {})
  assert.deepEqual(state0.permissions, [])

  assert.equal(await compat.rpc('capability-save', { name: 'write_file', group: 'main' }), true)
  assert.equal(data.permissionEffect('main', 'chief', 'write_file'), 'allow')
  const state1 = await compat.rpc('state', { since: state0.revision })
  assert.ok(state1.revision > state0.revision, 'capability-save bumps the revision')
  assert.equal(state1.permissions.length, 1)
  assert.equal(state1.permissions[0].scope, 'group')
  assert.equal(state1.permissions[0].tool, 'write_file')
  assert.equal(state1.permissions[0].effect, 'allow')

  assert.equal(await compat.rpc('capability-approve', { name: 'write_file', group: 'main' }), true)
  assert.equal(data.permissionEffect('main', 'coder', 'write_file'), 'allow')

  assert.equal(await compat.rpc('bot-capability', { botId: 'chief', name: 'write_file', attached: true, mode: 'catalog', group: 'main' }), true)
  assert.equal(data.permissionEffect('main', 'chief', 'write_file'), 'ask', 'catalog asks')
  assert.equal(data.permissionEffect('main', 'coder', 'write_file'), 'allow', 'group rule still covers coder')

  assert.equal(await compat.rpc('bot-capability', { botId: 'chief', name: 'write_file', attached: true, mode: 'always', group: 'main' }), true)
  assert.equal(data.permissionEffect('main', 'chief', 'write_file'), 'allow')

  assert.equal(await compat.rpc('capability-delete', { name: 'write_file', group: 'main' }), true)
  assert.equal(data.permissionEffect('main', 'chief', 'write_file'), 'allow', 'bot rule survives the group delete')
  assert.equal(data.permissionEffect('main', 'coder', 'write_file'), 'ask')

  const state2 = await compat.rpc('state', { since: state1.revision })
  assert.ok(state2.revision > state1.revision, 'each change bumps the revision')
})

test('*: a wildcard tool rule is stored empty and covers every tool', async (t) => {
  const { data } = await setup(t, null)
  const row = data.setPermission({ scope: 'bot', group: 'main', bot: 'chief', tool: '*', effect: 'allow' })
  assert.equal(row.tool, '')
  assert.equal(data.permissionEffect('main', 'chief', 'write_file'), 'allow')
  assert.equal(data.permissionEffect('main', 'chief', 'remember'), 'allow')
  // An exact rule still wins over the wildcard in the same scope.
  data.setPermission({ scope: 'bot', group: 'main', bot: 'chief', tool: 'remember', effect: 'deny' })
  assert.equal(data.permissionEffect('main', 'chief', 'remember'), 'deny')
  assert.equal(data.permissionEffect('main', 'chief', 'write_file'), 'allow')
})

test('delete-bot, delete-room and rename keep the rules table consistent', async (t) => {
  const { data, compat } = await setup(t, null)
  data.setPermission({ scope: 'bot', group: 'main', bot: 'chief', tool: 'write_file', effect: 'allow' })
  data.setPermission({ scope: 'bot', group: 'main', bot: 'coder', tool: 'write_file', effect: 'allow' })
  data.setPermission({ scope: 'group', group: 'main', tool: '*', effect: 'deny' })

  await compat.rpc('delete-bot', { id: 'coder' })
  assert.equal(data.permissionsForBot('coder').length, 0, 'no orphan bot rules')
  assert.ok(data.listPermissions().every((r) => r.bot !== 'coder'))

  await compat.rpc('update-room', { id: 'main', name: 'team' })
  assert.equal(data.listPermissions().filter((r) => r.group === 'team').length, 2)
  assert.equal(data.listPermissions().filter((r) => r.group === 'main').length, 0)
  assert.equal(data.permissionEffect('team', 'chief', 'write_file'), 'allow')

  data.createGroup({ name: 'spare', adminBot: 'chief' })
  await compat.rpc('delete-room', { id: 'team' })
  assert.equal(data.listPermissions().length, 0, 'no orphan group rules')
})

test(':perms lists and sets rules', async (t) => {
  const { data } = await setup(t, null)
  assert.equal(listPermissions(data), 'no permission rules')
  assert.match(setPermission(data, 'main', '*', 'write_file', 'allow'), /set main \* write_file allow/)
  assert.match(setPermission(data, 'main', 'chief', '*', 'deny'), /set main chief \* deny/)
  assert.match(listPermissions(data, 'main'), /main \* write_file allow/)
  assert.match(listPermissions(data, 'main'), /main chief \* deny/)
  assert.equal(data.permissionEffect('main', 'coder', 'write_file'), 'allow')
  assert.equal(data.permissionEffect('main', 'chief', 'write_file'), 'deny')
  assert.match(setPermission(data, 'main', 'chief', 'write_file', 'maybe'), /must be ask, allow or deny/)
})

test('manage actions are never skipped by an allow rule (hard guard)', async (t) => {
  let asks = 0
  const { byName, data } = await setup(t, async () => { asks += 1; return true })
  data.setPermission({ scope: 'group', group: 'main', bot: '', tool: '*', effect: 'allow' })
  const created = JSON.parse(await byName('manage_bot').execute(
    { action: 'create', name: 'planner', instructions: 'Plan.' }, fakeContext('chief'),
  ))
  assert.equal(created.ok, true)
  assert.equal(asks, 1, 'manage_bot still asks despite the allow rule')

  // list never asks, with or without a rule.
  const list = JSON.parse(await byName('manage_bot').execute({ action: 'list' }, fakeContext('chief')))
  assert.equal(list.ok, true)
  assert.equal(asks, 1)
})

test('state carries rules per bot and per group, additively', async (t) => {
  const { data, compat } = await setup(t, null)
  data.setPermission({ scope: 'bot', group: 'main', bot: 'chief', tool: 'write_file', effect: 'allow' })
  data.setPermission({ scope: 'group', group: 'main', tool: '*', effect: 'ask' })
  const state = await compat.rpc('state', {})
  assert.equal(state.permissions.length, 2)
  const chief = state.bots.find((b) => b.id === 'bot:chief')
  assert.deepEqual(chief.permissions.map((p) => [p.scope, p.tool, p.effect]), [['bot', 'write_file', 'allow']])
  assert.deepEqual(chief.capabilities, [])
  assert.deepEqual(chief.packs, [])
  const room = state.rooms.find((r) => r.id === 'room:main')
  assert.deepEqual(room.permissions.map((p) => [p.scope, p.tool, p.effect]), [['group', '', 'ask']])
  assert.equal(state.capabilities.length, 0)
})
