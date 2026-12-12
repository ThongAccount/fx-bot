// One turn of a group: every reply of the turn carries the same turn id, and a
// bot that replies after another bot reads what the earlier bots said and
// called. The block is built here, in the reply path, so every mode gets it.

import { buildTurnContext, newTurnId, promptText } from './context.js'

/**
 * The replies and tool calls of one turn, grouped by bot, in the order each bot
 * first appears. Only replies and calls: never a tool result.
 */
export function entriesSoFar(data, group, turnId) {
  const order = []
  const byBot = new Map()

  function entry(bot) {
    let found = byBot.get(bot)
    if (!found) {
      found = { bot, reply: '', calls: [] }
      byBot.set(bot, found)
      order.push(bot)
    }
    return found
  }

  for (const row of data.turnReplies(group, turnId)) {
    const found = entry(row.bot)
    found.reply = found.reply === '' ? row.text : `${found.reply} ${row.text}`
  }
  for (const call of data.toolCallsForTurn(group, turnId)) {
    entry(call.bot).calls.push(call)
  }
  return order.map((bot) => byBot.get(bot))
}

/**
 * The text one bot sees on one reply: the block of the earlier rows of this
 * turn, then the message unchanged. A turn whose only reply this is has no
 * earlier rows, so it gets no block.
 */
export function replyPrompt({ data, group, turnId, message }) {
  const block = buildTurnContext({ group, turnId, entries: entriesSoFar(data, group, turnId) })
  return promptText(block, message)
}

/**
 * Run `bots` in order with one turn id. `prompt(bot, { message, turnId })`
 * sends one bot's prompt; the reply path builds its block from that turn id.
 */
export async function runTurn({ group, bots, message, turnId = newTurnId(), prompt }) {
  for (const bot of bots) await prompt(bot, { message, turnId })
  return { turnId, bots: bots.slice() }
}
