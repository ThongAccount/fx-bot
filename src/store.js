import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i

export function isName(value) {
  return typeof value === 'string' && NAME.test(value)
}

export function assertName(value, what) {
  if (!isName(value)) throw new Error(`${what} must be 1 to 32 letters, digits, "_" or "-"`)
}

/** Default data folder: ./data next to the app. */
export function dataDir() {
  return join(process.cwd(), 'data')
}

export function indexFile(dir) {
  return join(dir, 'index.json')
}

export function sessionKey(group, bot) {
  return `${group}/${bot}`
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export async function readIndex(dir = dataDir()) {
  const text = await readText(indexFile(dir))
  if (text === null) return {}
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    // A hand-edited or half-written index must not lose the other keys silently.
    throw new Error(`Index file is not valid JSON: ${indexFile(dir)}`)
  }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

export async function writeIndex(dir, index) {
  await writeJson(indexFile(dir), index)
}

/**
 * Map "<group>/<bot>" to a libfx session id, and reuse it on later calls.
 * The first call asks the agent for a fresh `wrun_...` id and stores it.
 */
export async function sessionIdFor(agent, group, bot, options = {}) {
  assertName(group, 'group')
  assertName(bot, 'bot')
  const dir = options.dir ?? dataDir()
  const key = sessionKey(group, bot)
  const index = await readIndex(dir)
  const existing = index[key]
  if (typeof existing === 'string' && existing.length > 0) {
    return { key, sessionId: existing, created: false }
  }
  const sessionId = await agent.newSessionId()
  index[key] = sessionId
  await writeIndex(dir, index)
  return { key, sessionId, created: true }
}

export function historyFile(dir, group, bot) {
  return join(dir, 'history', group, `${bot}.jsonl`)
}

export function groupFile(dir, group) {
  return join(dir, 'groups', `${group}.jsonl`)
}

async function appendLine(path, record) {
  await mkdir(dirname(path), { recursive: true })
  await appendFile(path, `${JSON.stringify(record)}\n`)
}

async function readLines(path) {
  const text = await readText(path)
  if (text === null) return []
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return { text: line }
      }
    })
}

/** Our own message log, because a libfx checkpoint is opaque bytes. */
export async function appendHistory(dir, group, bot, record) {
  assertName(group, 'group')
  assertName(bot, 'bot')
  await appendLine(historyFile(dir, group, bot), { at: new Date().toISOString(), ...record })
}

export async function readHistory(dir, group, bot) {
  assertName(group, 'group')
  assertName(bot, 'bot')
  return readLines(historyFile(dir, group, bot))
}

/** The per-group log that post_to_group writes and read_group_history reads. */
export async function appendGroupMessage(dir, group, record) {
  assertName(group, 'group')
  await appendLine(groupFile(dir, group), { at: new Date().toISOString(), group, ...record })
}

export async function readGroupMessages(dir, group, limit = 10) {
  assertName(group, 'group')
  const all = await readLines(groupFile(dir, group))
  const n = Math.max(1, Math.trunc(limit) || 10)
  return all.slice(-n)
}
