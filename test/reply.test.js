import test from 'node:test'
import assert from 'node:assert/strict'

import { askLine, isYes, replyTargets } from '../src/reply.js'

test('admin mode calls the admin only', () => {
  assert.deepEqual(
    replyTargets({ adminBot: 'chief', replyMode: 'admin', members: ['chief', 'coder'] }),
    ['chief'],
  )
})

test('all mode calls every member', () => {
  assert.deepEqual(
    replyTargets({ adminBot: 'chief', replyMode: 'all', members: ['coder', 'chief'] }),
    ['coder', 'chief'],
  )
})

test('all mode asks before it sends, and only "yes" agrees', () => {
  const bots = ['chief', 'coder', 'planner']
  assert.equal(askLine(bots), 'This calls 3 bots: chief, coder, planner. Type yes to send.')
  assert.equal(isYes('yes'), true)
  assert.equal(isYes('  YES  '), true)
  assert.equal(isYes('y'), false)
  assert.equal(isYes('no'), false)
  assert.equal(isYes(''), false)
})
