import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readIndex, sessionIdFor, sessionKey } from '../src/store.js'
import { makeTools } from '../src/tools.js'

let ids = 0

function fakeAgent() {
  let made = 0
  return {
    calls: () => made,
    newSessionId: async () => {
      made += 1
      ids += 1
      return `wrun_test${String(ids).padStart(10, '0')}`
    },
  }
}

function fakeContext(bot) {
  return { signal: new AbortController().signal, executionId: 'exec_1', sessionId: 'wrun_test', context: { group: 'main', bot } }
}

test('the index maps a group+bot to one stable session id', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-index-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const firstAgent = fakeAgent()
  const first = await sessionIdFor(firstAgent, 'main', 'chief', { dir })
  assert.equal(first.created, true)
  assert.match(first.sessionId, /^wrun_[a-z0-9]+$/)

  const secondAgent = fakeAgent()
  const second = await sessionIdFor(secondAgent, 'main', 'chief', { dir })
  assert.equal(second.created, false)
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(secondAgent.calls(), 0, 'a later prompt must reuse the stored id')

  const other = await sessionIdFor(fakeAgent(), 'side', 'coder', { dir })
  assert.notEqual(other.sessionId, first.sessionId)

  const index = await readIndex(dir)
  assert.deepEqual(index, {
    [sessionKey('main', 'chief')]: first.sessionId,
    [sessionKey('side', 'coder')]: other.sessionId,
  })
})

test('the tools write and read a group log with a fake context', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-tools-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const tools = makeTools({ dir, groups: ['main', 'side'] })
  const post = tools.find((tool) => tool.name === 'post_to_group')
  const read = tools.find((tool) => tool.name === 'read_group_history')

  for (const tool of tools) {
    assert.equal(typeof tool.idempotent, 'boolean', `${tool.name} must set idempotent`)
  }

  const posted = await post.execute({ group: 'side', message: 'chief: schema is ready' }, fakeContext('chief'))
  assert.deepEqual(posted, { ok: true, group: 'side', from: 'chief', chars: 22 })

  await post.execute({ group: 'side', message: 'coder: tests pass' }, fakeContext('coder'))

  const result = JSON.parse(await read.execute({ group: 'side', limit: 5 }, fakeContext('chief')))
  assert.equal(result.group, 'side')
  assert.equal(result.count, 2)
  assert.equal(result.messages[1].text, 'coder: tests pass')
  assert.equal(result.messages[1].from, 'coder')

  const lastOne = JSON.parse(await read.execute({ group: 'side', limit: 1 }, fakeContext('chief')))
  assert.equal(lastOne.count, 1)
  assert.equal(lastOne.messages[0].from, 'coder')

  await assert.rejects(post.execute({ group: 'nope', message: 'hi' }, fakeContext('chief')), /Unknown group/)
  await assert.rejects(post.execute({ group: 'side', message: '  ' }, fakeContext('chief')), /non-empty/)
  await assert.rejects(read.execute({ group: 'nope' }, fakeContext('chief')), /Unknown group/)
})
