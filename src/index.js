#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { agents, closeAgents } from './agents.js'
import { BOTS, GROUPS } from './bots.js'
import {
  readHistory,
  readIndex,
  sessionIdFor,
  sessionKey,
  appendHistory,
  dataDir,
} from './store.js'

const dir = dataDir()
let last = null // { group, bot } of the last prompt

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
  if (!GROUPS.includes(group)) throw new Error(`Unknown group "${group}". Groups: ${GROUPS.join(', ')}`)
  if (!BOTS[bot]) throw new Error(`Unknown bot "${bot}". Bots: ${Object.keys(BOTS).join(', ')}`)
}

async function list() {
  const index = await readIndex(dir)
  out('')
  for (const group of GROUPS) {
    out(`group ${group}`)
    for (const bot of Object.keys(BOTS)) {
      const key = sessionKey(group, bot)
      const id = index[key]
      out(`  ${bot.padEnd(8)} ${typeof id === 'string' ? `session ${id}` : 'no session yet'}`)
    }
  }
  out('')
}

async function post(group, bot, message) {
  checkTarget(group, bot)
  last = { group, bot }

  const { sessionId, created } = await sessionIdFor(agents[bot], group, bot, { dir })
  if (created) out(`[session created for ${group}/${bot}: ${sessionId}]`)

  // context reaches the tools, so post_to_group knows who sent the message
  const session = agents[bot].session(sessionId, { context: { group, bot } })
  await appendHistory(dir, group, bot, { role: 'user', text: message })

  out(`\n${bot}@${group}>`)
  const turn = session.prompt(message)
  let reply = ''
  for await (const event of turn) {
    if (event.type === 'text_delta') {
      reply += event.delta
      stdout.write(event.delta)
    } else if (event.type === 'tool_start') {
      stdout.write(`\n[tool ${event.name} start]\n`)
    } else if (event.type === 'tool_end') {
      stdout.write(`[tool ${event.name} ${event.isError ? 'failed' : 'done'}]\n`)
    }
  }
  const result = await turn.result
  stdout.write('\n')
  if (result.stopReason === 'error') {
    out(`[turn error: ${result.error?.message ?? 'unknown error'}]`)
  }

  await appendHistory(dir, group, bot, {
    role: 'assistant',
    text: reply,
    stopReason: result.stopReason ?? null,
  })
}

async function history(group, bot) {
  checkTarget(group, bot)
  const entries = await readHistory(dir, group, bot)
  if (entries.length === 0) {
    out(`\nno stored messages for ${group}/${bot}\n`)
    return
  }
  out('')
  for (const entry of entries) {
    const who = entry.role === 'assistant' ? `${bot}` : `you`
    out(`[${entry.at ?? '-'}] ${who}: ${entry.text ?? ''}`)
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

async function main() {
  usage()
  out('')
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
    await closeAgents()
  }
}

main().catch((error) => {
  console.error('Fatal:', error)
  process.exitCode = 1
})
