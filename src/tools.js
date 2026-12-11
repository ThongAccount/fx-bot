import { assertName } from './names.js'

const MAX_MESSAGE_CHARS = 4000
// libfx rejects a tool result over 64 KiB, so stay under it.
const MAX_RESULT_BYTES = 60 * 1024

function clip(text) {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= MAX_RESULT_BYTES) return text
  const note = `\n[truncated: ${bytes} bytes]`
  return Buffer.from(text, 'utf8').subarray(0, MAX_RESULT_BYTES - note.length).toString('utf8') + note
}

function callerName(context) {
  const bot = context?.context?.bot
  return typeof bot === 'string' && bot !== '' ? bot : 'unknown'
}

/**
 * The two tools both bots share. `data` is the data module, `groups` the known
 * groups; a fake `{ sessionId, executionId, signal, context }` is enough to
 * call `execute()` in a test.
 */
export function makeTools({ data, groups }) {
  const known = new Set(groups)

  function checkGroup(value) {
    if (typeof value !== 'string' || !known.has(value)) {
      throw new Error(`Unknown group "${value ?? ''}". Groups: ${[...known].join(', ')}`)
    }
    assertName(value, 'group')
    return value
  }

  return [
    {
      name: 'post_to_group',
      description:
        'Write a short message into another group log, so the bots there can read it. Use it to hand work over or report status.',
      inputSchema: {
        type: 'object',
        properties: {
          group: { type: 'string', description: 'Target group name, for example "main" or "side".' },
          message: { type: 'string', description: `The message to post, at most ${MAX_MESSAGE_CHARS} characters.` },
        },
        required: ['group', 'message'],
        additionalProperties: false,
      },
      idempotent: false,
      writes: true,
      async execute(input, context) {
        const group = checkGroup(input?.group)
        const message = input?.message
        if (typeof message !== 'string' || message.trim() === '') {
          throw new Error('message must be a non-empty string')
        }
        const text = message.slice(0, MAX_MESSAGE_CHARS)
        const from = callerName(context)
        data.appendMessage(group, from, text)
        return { ok: true, group, from, chars: text.length }
      },
    },
    {
      name: 'read_group_history',
      description:
        'Read the last messages of a group log. Use it to see what another bot posted before you answer.',
      inputSchema: {
        type: 'object',
        properties: {
          group: { type: 'string', description: 'Group name to read.' },
          limit: { type: 'integer', description: 'How many messages to read, 1 to 50. Default 10.' },
        },
        required: ['group'],
        additionalProperties: false,
      },
      idempotent: true,
      async execute(input) {
        const group = checkGroup(input?.group)
        const asked = Number.isInteger(input?.limit) ? input.limit : 10
        const limit = Math.min(Math.max(asked, 1), 50)
        const messages = data.recentMessages(group, limit).map((row) => ({
          from: row.author,
          text: row.text,
          at: row.created_at,
        }))
        return clip(JSON.stringify({ group, count: messages.length, messages }))
      },
    },
  ]
}
