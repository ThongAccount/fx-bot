import test from 'node:test'
import assert from 'node:assert/strict'

import {
  lastRequest,
  logDeltaSummary,
  logEvent,
  logNoToolCall,
  logRequest,
  logToolArguments,
  rememberRequest,
} from '../src/debug.js'

test('the debug logger stays quiet when FX_DEBUG is unset', () => {
  const lines = []
  const quiet = { env: {}, write: (text) => lines.push(text) }
  const body = {
    model: 'deepseek-chat',
    stream: true,
    apiKey: 'sk-secret',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read_group_history', parameters: { big: 'schema' } } }],
  }

  logRequest({ path: '/v1/chat/completions', body }, quiet)
  logEvent('tool_start', 'name=read_group_history', quiet)
  logToolArguments('read_group_history', '{"group":"side"}', quiet)
  logNoToolCall({ model: 'deepseek-chat', stream: true }, quiet)
  assert.deepEqual(lines, [])
  assert.equal(lastRequest(), null, 'nothing is remembered while debug is off')
})

test('the debug logger prints request, events and raw tool arguments when on', () => {
  const lines = []
  const loud = { env: { FX_DEBUG: '1' }, write: (text) => lines.push(text) }
  const body = {
    model: 'deepseek-chat',
    stream: true,
    apiKey: 'sk-secret',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read_group_history', parameters: { big: 'schema' } } }],
  }

  logRequest({ path: '/v1/chat/completions', body }, loud)
  rememberRequest(body)
  assert.deepEqual(lastRequest(), { model: 'deepseek-chat', stream: true })

  logEvent('tool_start', 'name=read_group_history', loud)
  assert.equal(logToolArguments('read_group_history', '{"group":"side"}', loud), true)
  assert.equal(logToolArguments('bad', '{"group":', loud), false)
  logNoToolCall({ model: 'deepseek-chat', stream: true }, loud)

  const text = lines.join('')
  assert.match(text, /request POST \/v1\/chat\/completions model=deepseek-chat stream=true tools=1 messages=1/)
  assert.match(text, /"tools":\["read_group_history"\]/, 'tool schemas shrink to names')
  assert.doesNotMatch(text, /sk-secret/, 'the key never reaches the log')
  assert.match(text, /event tool_start name=read_group_history/)
  assert.match(text, /tool args name=read_group_history parsed=true raw=\{"group":"side"\}/)
  assert.match(text, /tool args name=bad parsed=false raw=\{"group":/)
  assert.match(text, /no tool call in this turn model=deepseek-chat stream=true/)
})

test('streamed text gets one summary line per turn, not one per token', () => {
  const lines = []
  const loud = { env: { FX_DEBUG: '1' }, write: (text) => lines.push(text) }

  logDeltaSummary({ text: { count: 142, chars: 5812 }, reasoning: { count: 30, chars: 900 } }, loud)
  assert.deepEqual(lines, [
    '[debug] text_delta count=142 chars=5812\n',
    '[debug] reasoning_delta count=30 chars=900\n',
  ])

  lines.length = 0
  logDeltaSummary({ text: { count: 3, chars: 40 } }, loud)
  assert.deepEqual(lines, ['[debug] text_delta count=3 chars=40\n'], 'nothing prints for no reasoning')

  lines.length = 0
  logDeltaSummary({}, { env: {} })
  assert.deepEqual(lines, [], 'quiet when FX_DEBUG is unset')
})
