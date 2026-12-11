import { join } from 'node:path'
import { createFxAgent } from 'libfx'
import { loadTeam } from './config.js'
import { createDebugFetch, isDebug } from './debug.js'
import { openData } from './data.js'
import { openDurability } from './durability.js'
import { prepareFxHome } from './home.js'
import { makeTools } from './tools.js'
import { prepareWorkDir } from './workdir.js'

// Home first: it sets FX_SESSIONS_DIR, so libfx `local()` below uses
// <FX_HOME>/sessions instead of its own temporary folder.
const { home } = prepareFxHome()

// The one folder the file tools may touch. Created before the agents exist.
export const workDir = prepareWorkDir({ fxHome: home })

const team = await loadTeam()

// Model, endpoint and key come from the environment so the same build points
// at DeepSeek, a router, or a local server.
const model = process.env.FX_MODEL?.trim() || 'deepseek-chat'
const baseUrl = process.env.OPENAI_BASE_URL?.trim() || 'https://api.deepseek.com/v1'
const contextWindow = Number.parseInt(process.env.FX_CONTEXT_WINDOW ?? '64000', 10) || 64000

// An OpenAI-compatible server is a "custom provider" in libfx 0.0.20.
// It needs a name, a base URL, and a model entry so libfx knows the limits.
const provider = {
  name: 'deepseek',
  baseUrl,
  models: {
    [model]: { contextWindow, supportsToolUse: true },
  },
}

const credentials = async () => ({ apiKey: process.env.OPENAI_API_KEY?.trim() ?? '' })

// One store for both agents, so they share the same session folder.
const durability = openDurability()

// All app data in one SQLite file under FX_HOME, never in the repo.
export const data = openData({
  file: join(home, 'bot', 'bot.db'),
  bots: Object.keys(team.bots),
  groups: team.groups,
})

export const groups = team.groups

const tools = makeTools({ data, groups, workDir })

function createBotAgent(name) {
  const options = {
    name,
    model,
    instructions: team.bots[name],
    tools,
    durability,
    provider,
    credentials,
  }
  // FX_DEBUG=1 only: log the outgoing request and the raw tool arguments.
  if (isDebug()) options.fetch = createDebugFetch()
  return createFxAgent(options)
}

// Created once per process. `agent.session(id)` then reopens a stored session.
export const agents = Object.fromEntries(Object.keys(team.bots).map((name) => [name, createBotAgent(name)]))

export function botNames() {
  return Object.keys(team.bots)
}

export async function closeAgents() {
  await Promise.all(Object.values(agents).map((agent) => agent.close()))
}
