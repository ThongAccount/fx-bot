import { createFxAgent } from 'libfx'
import { BOTS, GROUPS } from './bots.js'
import { openDurability } from './durability.js'
import { dataDir } from './store.js'
import { makeTools } from './tools.js'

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
const tools = makeTools({ dir: dataDir(), groups: GROUPS })

function createBotAgent(name) {
  return createFxAgent({
    name,
    model,
    instructions: BOTS[name].instructions,
    tools,
    durability,
    provider,
    credentials,
  })
}

// Created once per process. `agent.session(id)` then reopens a stored session.
export const agents = Object.fromEntries(Object.keys(BOTS).map((name) => [name, createBotAgent(name)]))

export async function closeAgents() {
  await Promise.all(Object.values(agents).map((agent) => agent.close()))
}
