import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'
import { makeTools } from '../src/tools.js'

function fakeContext(bot) {
  return {
    signal: new AbortController().signal,
    executionId: 'exec_1',
    sessionId: 'wrun_test',
    context: { group: 'main', bot },
  }
}

test('the tools write and read a group log with a fake context', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-tools-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const data = openData({ file: join(dir, 'bot', 'bot.db'), bots: ['chief', 'coder'], groups: ['main', 'side'] })
  t.after(() => data.close())

  const tools = makeTools({ data, groups: ['main', 'side'] })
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
  assert.match(result.messages[1].at, /^\d{4}-\d{2}-\d{2}T/)

  const lastOne = JSON.parse(await read.execute({ group: 'side', limit: 1 }, fakeContext('chief')))
  assert.equal(lastOne.count, 1)
  assert.equal(lastOne.messages[0].from, 'coder')

  await assert.rejects(post.execute({ group: 'nope', message: 'hi' }, fakeContext('chief')), /Unknown group/)
  await assert.rejects(post.execute({ group: 'side', message: '  ' }, fakeContext('chief')), /non-empty/)
  await assert.rejects(read.execute({ group: 'nope' }, fakeContext('chief')), /Unknown group/)
})
