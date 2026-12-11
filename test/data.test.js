import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openData } from '../src/data.js'

async function tempFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fx-bot-data-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'bot', 'bot.db')
}

test('the session index keeps one id per group+bot, on disk', async (t) => {
  const file = await tempFile(t)

  const first = openData({ file, bots: ['chief', 'coder'], groups: ['main', 'side'] })
  assert.equal(first.getSessionId('main', 'chief'), null)

  first.setSessionId('main', 'chief', 'wrun_test0000000001')
  first.setSessionId('side', 'coder', 'wrun_test0000000002')
  assert.equal(first.getSessionId('main', 'chief'), 'wrun_test0000000001')
  assert.equal(first.getSessionId('main', 'coder'), null)
  first.close()

  // A restart opens the same file and reads the same ids.
  const second = openData({ file })
  t.after(() => second.close())
  assert.equal(second.getSessionId('main', 'chief'), 'wrun_test0000000001')
  assert.equal(second.getSessionId('side', 'coder'), 'wrun_test0000000002')

  // One row per group+bot, so a new id replaces the old one.
  second.setSessionId('main', 'chief', 'wrun_test0000000003')
  assert.equal(second.getSessionId('main', 'chief'), 'wrun_test0000000003')
})

test('the message log keeps order and a limit per group', async (t) => {
  const file = await tempFile(t)
  const data = openData({ file, bots: ['chief'], groups: ['main', 'side'] })
  t.after(() => data.close())

  data.appendMessage('side', 'chief', 'first')
  data.appendMessage('side', 'coder', 'second')
  data.appendMessage('side', 'chief', 'third')
  data.appendMessage('main', 'chief', 'other group')

  const lastTwo = data.recentMessages('side', 2)
  assert.deepEqual(
    lastTwo.map((row) => row.text),
    ['second', 'third'],
  )
  assert.equal(lastTwo[0].author, 'coder')
  assert.match(lastTwo[0].created_at, /^\d{4}-\d{2}-\d{2}T/)

  assert.equal(data.recentMessages('side', 10).length, 3)
  assert.equal(data.recentMessages('nope', 10).length, 0)

  assert.deepEqual(data.listGroups(), ['main', 'side'])
  assert.throws(() => data.appendMessage('side', 'chief', '  '), /non-empty/)
  assert.throws(() => data.getSessionId('bad group', 'chief'), /group must be/)
})
