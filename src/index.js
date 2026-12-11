#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { lastRequest, logEvent, logNoToolCall, toolInputMark } from './debug.js'

// Loaded here so a refused FX_HOME ends with one clear line, not a stack trace.
const app = await import('./agents.js').catch((error) => {
  console.error(`Fatal: ${error?.message ?? error}`)
  process.exit(1)
})
const { agents, botNames, closeAgents, data, groups } = app

let last = null // { group, bot } of the last prompt
let closing = false

function out(text) {
  stdout.write(`${text}\n`)
}

function usage() {
  out('Commands:')
  out('  :list                     show groups, bots and whether a session exists')
  out('  :post <group> <bot> <message>   send a message and stream the reply')
  out('  :history <group> <bot>    print the stored conversation')
  out('  :quit                     leave')
  out('  <text>                    send to the last group and bot')
}

function checkTarget(group, bot) {
  if (!groups.includes(group)) throw new Error(`Unknown group "${group}". Groups: ${groups.join(', ')}`)
  if (!botNames().includes(bot)) throw new Error(`Unknown bot "${bot}". Bots: ${botNames().join(', ')}`)
}

/** One session id per group+bot, created with agent.newSessionId() on first use. */
async function sessionIdFor(group, bot) {
  const existing = data.getSessionId(group, bot)
  if (existing) return { sessionId: existing, created: false }
  const sessionId = await agents[bot].newSessionId()
  data.setSessionId(group, bot, sessionId)
  return { sessionId, created: true }
}

async function list() {
  out('')
  for (const group of groups) {
    out(`group ${group}`)
    for (const bot of botNames()) {
      const id = data.getSessionId(group, bot)
      out(`  ${bot.padEnd(8)} ${id ? `session ${id}` : 'no session yet'}`)
    }
  }
  out('')
}

async function post(group, bot, message) {
  checkTarget(group, bot)
  last = { group, bot }

  const { sessionId, created } = await sessionIdFor(group, bot)
  if (created) out(`[session created for ${group}/${bot}: ${sessionId}]`)

  // context reaches the tools, so post_to_group knows who sent the message
  const session = agents[bot].session(sessionId, { context: { group, bot } })
  data.appendMessage(group, `you:${bot}`, message)

  out(`\n${bot}@${group}>`)
  const turn = session.prompt(message)
  logEvent('turn_start', `session=${sessionId} messageId=${turn.messageId}`, {})
  let reply = ''
  let toolCalls = 0
  try {
    for await (const event of turn) {
      if (event.type === 'text_delta') {
        reply += event.delta
        stdout.write(event.delta)
        logEvent('text_delta', `chars=${event.delta.length}`, {})
      } else if (event.type === 'reasoning_delta') {
        logEvent('reasoning_delta', `chars=${event.delta.length}`, {})
      } else if (event.type === 'tool_start') {
        toolCalls += 1
        stdout.write(`\n[tool ${event.name} start]\n`)
        logEvent('tool_start', `name=${event.name} id=${event.id} input=${toolInputMark(event)}`, {})
      } else if (event.type === 'tool_end') {
        stdout.write(`[tool ${event.name} ${event.isError ? 'failed' : 'done'}]\n`)
        logEvent('tool_end', `name=${event.name} isError=${event.isError}`, {})
      }
    }
  } catch (error) {
    logEvent('error', `thrown=${error?.message ?? error}`, {})
    throw error
  }
  const result = await turn.result
  stdout.write('\n')
  logEvent('turn_end', `stopReason=${result.stopReason}`, {})
  if (result.stopReason === 'error') {
    logEvent('error', `message=${result.error?.message ?? 'unknown error'}`, {})
    out(`[turn error: ${result.error?.message ?? 'unknown error'}]`)
  }
  if (toolCalls === 0) {
    logNoToolCall(lastRequest() ?? { model: process.env.FX_MODEL, stream: 'unknown' }, {})
  }

  if (reply.trim() !== '') data.appendMessage(group, bot, reply)
}

async function history(group, bot) {
  checkTarget(group, bot)
  const entries = data
    .recentMessages(group, 500)
    .filter((row) => row.author === bot || row.author === `you:${bot}`)
  if (entries.length === 0) {
    out(`\nno stored messages for ${group}/${bot}\n`)
    return
  }
  out('')
  for (const entry of entries) {
    const who = entry.author.startsWith('you:') ? 'you' : entry.author
    out(`[${entry.created_at}] ${who}: ${entry.text}`)
  }
  out('')
}

async function handle(line) {
  const text = line.trim()
  if (text === '') return

  if (!text.startsWith(':')) {
    if (!last) {
      out('No bot used yet. Use :post <group> <bot> <message> first.')
      return
    }
    await post(last.group, last.bot, text)
    return
  }

  const [command, ...rest] = text.split(/\s+/)
  switch (command) {
    case ':list':
      await list()
      break
    case ':post': {
      const [group, bot, ...words] = rest
      const message = words.join(' ')
      if (!group || !bot || message === '') {
        out('Usage: :post <group> <bot> <message>')
        return
      }
      await post(group, bot, message)
      break
    }
    case ':history': {
      const [group, bot] = rest
      if (!group || !bot) {
        out('Usage: :history <group> <bot>')
        return
      }
      await history(group, bot)
      break
    }
    case ':help':
      usage()
      break
    case ':quit':
    case ':exit':
      return 'quit'
    default:
      out(`Unknown command ${command}. Try :help.`)
  }
}

async function shutdown(code = 0) {
  if (closing) return
  closing = true
  try {
    await closeAgents()
    data.close()
  } finally {
    process.exit(code)
  }
}

async function main() {
  usage()
  out('')
  process.once('SIGINT', () => {
    out('\nClosing the agents...')
    shutdown(0)
  })

  const rl = createInterface({ input: stdin, output: stdout })
  try {
    for await (const line of rl) {
      try {
        if ((await handle(line)) === 'quit') break
      } catch (error) {
        out(`Error: ${error?.message ?? error}`)
      }
    }
  } finally {
    rl.close()
    if (!closing) {
      closing = true
      await closeAgents()
      data.close()
    }
  }
}

main().catch((error) => {
  console.error('Fatal:', error)
  process.exitCode = 1
})
