import test from 'node:test'
import assert from 'node:assert/strict'

import { askLine, isYes, replyTargets } from '../src/reply.js'

test('admin mode calls the admin only', () => {
  assert.deepEqual(
    replyTargets({ adminBot: 'chief', replyMode: 'admin', members: ['chief', 'coder'] }),
    ['chief'],
  )
})

test('all mode runs the admin first, then the members by join order', () => {
  assert.deepEqual(
    replyTargets({ adminBot: 'chief', replyMode: 'all', members: ['coder', 'chief', 'planner'] }),
    ['chief', 'coder', 'planner'],
  )
  assert.deepEqual(
    replyTargets({ adminBot: 'chief', replyMode: 'chain', members: ['coder', 'chief'] }),
    ['coder', 'chief'],
    'chain runs the members in join order, not admin first',
  )
})

test('all mode asks before it sends, and only "yes" agrees', () => {
  const bots = ['chief', 'coder', 'planner']
  assert.equal(askLine(bots), 'This calls 3 bots, one after another: chief, coder, planner. Type yes to send.')
  assert.equal(isYes('yes'), true)
  assert.equal(isYes('  YES  '), true)
  assert.equal(isYes('y'), false)
  assert.equal(isYes('no'), false)
  assert.equal(isYes(''), false)
})
