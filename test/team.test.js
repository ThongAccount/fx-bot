import test from 'node:test'
import assert from 'node:assert/strict'

import { resolvedModel, sessionOptionsFor } from '../src/team.js'

const env = { FX_MODEL: 'env-model' }

test('a bot with no model follows FX_MODEL', () => {
  assert.equal(resolvedModel({ name: 'new', model: null }, env), 'env-model')
  assert.equal(resolvedModel({ name: 'new' }, env), 'env-model')
  assert.equal(resolvedModel({ name: 'new', model: '  ' }, env), 'env-model')
  assert.equal(resolvedModel({ name: 'new', model: null }, {}), 'deepseek-chat')
})

test('a bot with a model keeps it', () => {
  assert.equal(resolvedModel({ name: 'chief', model: 'own-model' }, env), 'own-model')
})

test('a bot with a model gets it in the session options', () => {
  const own = sessionOptionsFor(
    { name: 'chief', model: 'own-model', instructions: 'Plan.' },
    'main',
    env,
  )
  assert.deepEqual(own, {
    instructions: 'Plan.',
    context: { group: 'main', bot: 'chief' },
    model: 'own-model',
  })
})

test('a bot with no model passes no model, so FX_MODEL applies', () => {
  const inherited = sessionOptionsFor({ name: 'new', model: null, instructions: 'Work.' }, 'main', env)
  assert.deepEqual(inherited, {
    instructions: 'Work.',
    context: { group: 'main', bot: 'new' },
  })
  assert.equal('model' in inherited, false)
})
