// One turn of a group: the bots run one after another, admin first, and each
// one sees what the bots before it said and called in this same turn.

import { buildTurnContext, newTurnId, promptText } from './context.js'

/** What the bots already done in this turn said and called, in run order. */
export function entriesSoFar(data, group, turnId, bots) {
  const replies = data.turnReplies(group, turnId)
  const calls = data.toolCallsForTurn(group, turnId)
  return bots.map((bot) => ({
    bot,
    reply: replies
      .filter((row) => row.bot === bot)
      .map((row) => row.text)
      .join(' '),
    calls: calls.filter((call) => call.bot === bot),
  }))
}

/**
 * Run `bots` in order with one turn id. `prompt(bot, { message, context, text,
 * turnId })` sends one bot's prompt: `text` is the context block plus the
 * unchanged message, and `turnId` is the id every row of the turn must carry.
 */
export async function runTurn({ data, group, bots, message, turnId = newTurnId(), prompt }) {
  const done = []
  for (let index = 0; index < bots.length; index += 1) {
    const context = buildTurnContext({
      group,
      turnId,
      position: index + 1,
      total: bots.length,
      entries: entriesSoFar(data, group, turnId, done),
    })
    await prompt(bots[index], { message, context, text: promptText(context, message), turnId })
    done.push(bots[index])
  }
  return { turnId, bots: done.slice() }
}
