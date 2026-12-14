import { join } from 'node:path'
import { createFxAgent } from 'libfx'
import { createApprovals } from './approvals.js'
import { createDebugFetch, isDebug } from './debug.js'
import { openData } from './data.js'
import { openDurability } from './durability.js'
import { prepareFxHome } from './home.js'
import { seedTeam } from './seed.js'
import { resolvedModel } from './team.js'
import { makeTools } from './tools.js'
import { prepareWorkDir } from './workdir.js'

// Home first: it sets FX_SESSIONS_DIR, so libfx `local()` below uses
// <FX_HOME>/sessions instead of its own temporary folder.
const { home } = prepareFxHome()

// The one folder the file tools may touch. Created before the agents exist.
export const workDir = prepareWorkDir({ fxHome: home })

export const data = openData({ file: join(home, 'bot', 'bot.db') })

// Rows for turns a past process ran are never live again; drop them now.
// A turn this process starts writes fresh rows (see src/index.js).
try { data.clearRunningTurns() } catch { /* an older store */ }

// First run only: bots and groups start as rows in SQL, not as repo files.
seedTeam(data)

// Model, endpoint and key come from the environment so the same build points
// at DeepSeek, a router, or a local server.
const baseUrl = process.env.OPENAI_BASE_URL?.trim() || 'https://api.deepseek.com/v1'
const contextWindow = Number.parseInt(process.env.FX_CONTEXT_WINDOW ?? '64000', 10) || 64000

// An OpenAI-compatible server is a "custom provider" in libfx 0.0.20. The
// defaults apply to every model id, so a bot's own model needs no rebuild.
const provider = {
  name: 'deepseek',
  baseUrl,
  modelDefaults: { contextWindow, supportsToolUse: true },
}

const credentials = async () => ({ apiKey: process.env.OPENAI_API_KEY?.trim() ?? '' })

// One store for both agents, so they share the same session folder.
const durability = openDurability()

// Writer tools ask first. The web process replaces the waiter with one that
// also wakes the window; the REPL answers on its own line. `askApproval` is
// set in place, so the tools below always ask through this one object.
export const approvals = createApprovals({ data })

const tools = makeTools({
  data,
  workDir,
  askApproval: (approval) => approvals.ask(approval),
  onApprovalChanged: (approval) => approvals.onChanged(approval),
})

function createBotAgent(bot) {
  const options = {
    name: bot.name,
    model: resolvedModel(bot),
    instructions: bot.instructions,
    tools,
    durability,
    provider,
    credentials,
  }
  // FX_DEBUG=1 only: log the outgoing request and the raw tool arguments.
  if (isDebug()) options.fetch = createDebugFetch()
  return createFxAgent(options)
}

const agents = Object.fromEntries(data.listBots().map((bot) => [bot.name, createBotAgent(bot)]))

/**
 * The agent for `name`, created on first use so a bot added at runtime works.
 * The model and instructions of a turn come from the bot row in session().
 */
export function getAgent(name) {
  if (!agents[name]) {
    const bot = data.getBot(name)
    if (!bot) throw new Error(`no such bot "${name}"`)
    agents[name] = createBotAgent(bot)
  }
  return agents[name]
}

export function botNames() {
  return data.listBots().map((bot) => bot.name)
}

export async function closeAgents() {
  approvals.close()
  await Promise.all(Object.values(agents).map((agent) => agent.close()))
}
