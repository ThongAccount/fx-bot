// Small helpers for the team rules, kept out of agents.js so a test can call
// them without creating a real agent.

const DEFAULT_MODEL = 'deepseek-chat'

/** The bot's own model when it has one, else FX_MODEL, else the built-in. */
export function resolvedModel(bot, env = process.env) {
  const own = typeof bot?.model === 'string' ? bot.model.trim() : ''
  if (own !== '') return own
  const fromEnv = typeof env.FX_MODEL === 'string' ? env.FX_MODEL.trim() : ''
  return fromEnv === '' ? DEFAULT_MODEL : fromEnv
}

/**
 * The options for `agent.session(id, options)` on one turn. Instructions come
 * from the bot row, so an edit takes effect on the next turn. A model is set
 * only when the bot has its own, so a bot with none follows FX_MODEL.
 */
export function sessionOptionsFor(bot, group, env = process.env, turnId = null) {
  const options = {
    instructions: bot.instructions,
    context: { group, bot: bot.name },
  }
  // The tools read the turn id from here, so every call of a turn is filed under it.
  if (typeof turnId === 'string' && turnId !== '') options.context.turnId = turnId
  const own = typeof bot?.model === 'string' ? bot.model.trim() : ''
  if (own !== '') options.model = own
  return options
}
