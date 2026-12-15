// One turn of a group for the web UI: the bots run in order with one turn id,
// and each reply is yielded as soon as that bot finishes. The route writes the
// user rows; this module writes the replies.

import { logEvent } from './debug.js'
import { newTurnId } from './context.js'
import { resolvedModel, sessionOptionsFor } from './team.js'
import { replyPrompt } from './turn.js'

/** One session id per group+bot, created on first use, the same as the REPL. */
async function sessionIdFor(data, getAgent, group, bot) {
  const existing = data.getSessionId(group, bot)
  if (existing) return existing
  const sessionId = await getAgent(bot).newSessionId()
  data.setSessionId(group, bot, sessionId)
  return sessionId
}

/**
 * Yield `{ bot, text }` per bot, in order, or `{ bot, text, error }` when that
 * bot's turn fails. A failed bot does not stop the bots after it.
 *
 * `onProgress(status)` hears the turn move, in the order it happens:
 * `{ group, bot, turnId, phase, tool }` with phase `thinking` while the model
 * runs, `tool` while a tool call runs (`tool` names it), and `error` when the
 * bot's turn fails. The web layer turns this into the status line under the
 * user's message; the REPL keeps printing its own `[tool ...]` lines.
 */
export async function* askTurn({ data, getAgent, group, bots, message, turnId = newTurnId(), env = process.env, onProgress = null, signal = null, stopBot = null }) {
  for (const bot of bots) {
    const botRow = data.getBot(bot)
    const sessionId = await sessionIdFor(data, getAgent, group, bot)
    const options = sessionOptionsFor(botRow, group, env, turnId)
    const session = getAgent(bot).session(sessionId, options)
    const model = resolvedModel(botRow, env)
    const progress = (phase, tool = null) => {
      if (typeof onProgress !== 'function') return
      try { onProgress({ group, bot, turnId, phase, tool }) } catch { /* a closed surface */ }
    }
    // A stopped bot ends the turn for that bot. `signal` aborts the whole
    // turn (one bot's chat); `stopBot(bot)` says a compat stop named this
    // bot, so a group turn can cut just this bot and go on with the next.
    const stoppedHere = () => (signal?.aborted === true) || (typeof stopBot === 'function' && stopBot(bot) === true)
    if (stoppedHere()) {
      progress('error')
      yield { bot, text: '', error: 'stopped', stopped: true }
      continue
    }
    const controller = new AbortController()
    const forward = () => { try { controller.abort(signal?.reason) } catch { /* already closed */ } }
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener('abort', forward, { once: true })
    }
    const turn = session.prompt(replyPrompt({ data, group, turnId, message }), { signal: controller.signal })
    logEvent('turn_start', `session=${sessionId} messageId=${turn.messageId} bot=${bot} model=${model}`, {})
    let text = ''
    progress('thinking')
    try {
      for await (const event of turn) {
        if (event.type === 'text_delta') {
          text += event.delta
        } else if (event.type === 'tool_start') {
          logEvent('tool_start', `name=${event.name} id=${event.id}`, {})
          progress('tool', event.name)
        } else if (event.type === 'tool_end') {
          logEvent('tool_end', `name=${event.name} isError=${event.isError}`, {})
          progress('thinking')
        }
      }
      const result = await turn.result
      try { data.recordUsage({ bot, group, model, usage: result.usage }) } catch { /* usage is best-effort */ }
      logEvent('turn_end', `stopReason=${result.stopReason} bot=${bot} model=${model}`, {})
      if (result.stopReason === 'cancelled' || stoppedHere()) {
        logEvent('error', `message=stopped by the user bot=${bot}`, {})
        progress('error')
        yield { bot, text, error: 'stopped', stopped: true }
        continue
      }
      if (result.stopReason === 'error') {
        const detail = result.error?.message ?? 'unknown error'
        logEvent('error', `message=${detail}`, {})
        progress('error')
        yield { bot, text, error: detail }
        continue
      }
      if (text.trim() !== '') data.appendMessage(group, bot, text, turnId)
      yield { bot, text }
    } catch (error) {
      const detail = error?.message ?? String(error)
      logEvent('error', `thrown=${detail}`, {})
      progress('error')
      if (stoppedHere() || error?.name === 'AbortError') {
        yield { bot, text, error: 'stopped', stopped: true }
      } else {
        yield { bot, text, error: detail }
      }
    } finally {
      if (signal) signal.removeEventListener('abort', forward)
    }
  }
}
