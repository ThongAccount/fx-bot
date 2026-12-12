// The context block a bot gets at the top of its prompt in a chain turn.
//
// It holds only replies and tool calls of the same turn, never a tool result
// and never file contents. A bot that runs first gets no block.

export const MAX_BLOCK_BYTES = 4 * 1024
export const MAX_REPLY_CHARS = 2000
export const MAX_ARGS_CHARS = 300

/** One id for one turn, short enough to read in the block header. */
export function newTurnId(now = Date.now()) {
  return `t${now.toString(36)}${Math.random().toString(16).slice(2, 6)}`
}

function flat(text) {
  return String(text ?? '').replace(/\s*\n\s*/g, ' ').trim()
}

function cut(text, max) {
  const clean = flat(text)
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function entryLines(entry) {
  const lines = [`- ${entry.bot}: ${cut(entry.reply, MAX_REPLY_CHARS)}`]
  for (const call of entry.calls ?? []) {
    lines.push(`  called ${call.name}(${cut(call.args, MAX_ARGS_CHARS)}) -> ${call.ok ? 'ok' : 'refused'}`)
  }
  return lines
}

/**
 * The block for one bot, or '' for the first bot of a turn. When the whole
 * thing would pass 4 KiB the newest bots' entries are kept and one line says
 * that older ones were cut.
 */
export function buildTurnContext({ group, turnId, position, total, entries = [] }) {
  const earlier = (Array.isArray(entries) ? entries : []).filter(
    (entry) => entry && (typeof entry.reply === 'string' || (entry.calls?.length ?? 0) > 0),
  )
  if (earlier.length === 0) return ''

  const head = `[group ${group}, turn ${turnId}, you are ${position} of ${total}]`
  const lead = 'Earlier in this turn:'
  const notice = '(earlier entries cut)'
  const room = MAX_BLOCK_BYTES - Buffer.byteLength(`${head}\n${lead}`) - Buffer.byteLength(`\n${notice}`)

  const blocks = earlier.map(entryLines)
  const kept = []
  let used = 0
  let cutSome = false

  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const lines = blocks[i]
    const size = Buffer.byteLength(`\n${lines.join('\n')}`)
    if (used + size <= room) {
      kept.unshift(lines)
      used += size
      continue
    }
    if (kept.length === 0) {
      // The newest bot alone is too big, so keep the lines that still fit.
      const fitted = []
      for (const line of lines) {
        const add = Buffer.byteLength(`\n${line}`)
        if (used + add > room) break
        fitted.push(line)
        used += add
      }
      if (fitted.length > 0) kept.unshift(fitted)
    }
    cutSome = true
    break
  }

  if (kept.length === 0) return ''
  const lines = [head, lead, ...kept.flat()]
  if (cutSome) lines.push(notice)
  return lines.join('\n')
}

/** The text the model sees: the block once at the top, then the message as is. */
export function promptText(context, message) {
  return context === '' || context === undefined || context === null ? message : `${context}\n\n${message}`
}
