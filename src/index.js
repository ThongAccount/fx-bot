#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { newTurnId } from './context.js'
import { approvalText } from './approvals.js'
import { lastRequest, logDeltaSummary, logEvent, logNoToolCall, toolInputMark } from './debug.js'
import { isName } from './names.js'
import { defaultInstructions } from './data.js'
import { addMember, deleteBotPlan, deleteGroupPlan, duplicateBot, listPermissions, listSchedules, removeMember, setAdmin, setMainBot, setMode, pinMemoryNote, forgetMemoryNote, undoMemoryNote, setPermission } from './manage.js'
import { askLine, isYes, replyTargets } from './reply.js'
import { resolvedModel, sessionOptionsFor } from './team.js'
import { replyPrompt, runTurn } from './turn.js'

// Loaded here so a refused FX_HOME ends with one clear line, not a stack trace.
const app = await import('./agents.js').catch((error) => {
  console.error(`Fatal: ${error?.message ?? error}`)
  process.exit(1)
})
const { data, approvals, getAgent, closeAgents } = app

let last = null // { group, bot } of the last prompt
// The REPL turn this process writes and touches in the store (see
// promptBot below), so :rmbot and :rmgroup refuse while it runs here and
// a window turn in the other process refuses them too: both read the
// running-turn rows in src/data.js through src/delete-guards.js.
let replTurn = null // { turnId, rows: [{ group, bot }], timer }
let pending = null // a job that waits for yes: an "all" post, or a delete
let closing = false
// An approval the REPL must answer by typing. The prompt loop cannot read a
// second line while a turn runs, so the ask prints once and the next typed
// line answers it, ahead of any other input.
let replApproval = null // { approval, resolve }

function out(text) {
  stdout.write(`${text}\n`)
}

function usage() {
  out('Commands:')
  out('  :list                     bots, groups, admins, members and sessions')
  out('  :bots                     list the bots and their models')
  out('  :groups                   list the groups, admin and reply mode')
  out('  :post <group> <message>   send to the group: the admin, or every member after yes')
  out('  :post <group> <bot> <message>   send straight to one bot')
  out('  :history <group> <bot>    print the stored conversation')
  out('  :memory <bot> [query]     show a bot\'s notes and the notes shared with its group')
  out('  :pin <bot> <note text>    pin a note')
  out('  :forget <bot> <note text> forget a note')
  out('  :undo <bot>               undo the last memory change for a bot')
  out('  :newbot <name>            create a bot with default instructions')
  out('  :dupbot <bot>             copy a bot with a -copy suffix, no groups')
  out('  :newgroup <name>          create a group with the last bot as admin')
  out('  :add <group> <bot>        add a bot to a group')
  out('  :remove <group> <bot>     remove a bot from a group')
  out('  :mode <group> admin|all|chain   change the group reply mode')
  out('  :admin <group> <bot>      make a member the group admin')
  out('  :main <bot>               make a bot the main bot')
  out('  :rmbot <bot>              delete a bot, after yes')
  out('  :rmgroup <group>          delete a group, after yes')
  out('  :schedules                list stored schedules (nothing fires them yet)')
  out('  :perms [group]            list tool permission rules')
  out('  :perms <group> <bot|*> <tool|*> ask|allow|deny   set a tool permission rule')
  out('  :quit                     leave')
  out('  <text>                    send to the last group and bot')
}

function modelLabel(bot) {
  return bot.model === null ? 'FX_MODEL' : bot.model
}

function botLine(bot) {
  const groups = data.groupsForBot(bot.name)
  return `${bot.name.padEnd(10)} model=${modelLabel(bot).padEnd(24)} groups=${groups.length ? groups.join(', ') : 'none'}`
}

async function list() {
  const bots = data.listBots()
  const groups = data.listGroups()
  out('')
  out('bots:')
  if (bots.length === 0) out('  none')
  for (const bot of bots) out(`  ${botLine(bot)}`)
  out('groups:')
  if (groups.length === 0) out('  none')
  for (const group of groups) {
    const members = data.listMembers(group.name)
    out(`  ${group.name}  admin=${group.adminBot}  reply=${group.replyMode}  members=${members.length}`)
    for (const member of members) {
      const id = data.getSessionId(group.name, member.bot)
      out(`    ${member.bot.padEnd(10)} ${id ? `session ${id}` : 'no session yet'}`)
    }
  }
  out('')
}

function listGroups() {
  const groups = data.listGroups()
  out('')
  if (groups.length === 0) out('no groups')
  for (const group of groups) {
    const members = data.listMembers(group.name).map((row) => row.bot)
    out(`${group.name}  admin=${group.adminBot}  reply=${group.replyMode}  members=${members.length}: ${members.join(', ')}`)
  }
  out('')
}

function listBots() {
  const bots = data.listBots()
  out('')
  if (bots.length === 0) out('no bots')
  for (const bot of bots) out(botLine(bot))
  out('')
}

function checkGroup(name) {
  const group = data.getGroup(name)
  if (!group) {
    const names = data.listGroups().map((row) => row.name)
    throw new Error(`Unknown group "${name}". Groups: ${names.length ? names.join(', ') : 'none'}`)
  }
  return group
}

function checkBot(name) {
  const bot = data.getBot(name)
  if (!bot) {
    const names = data.listBots().map((row) => row.name)
    throw new Error(`Unknown bot "${name}". Bots: ${names.length ? names.join(', ') : 'none'}`)
  }
  return bot
}

/** The folder the session files live in, for the one line after a bot delete. */
function sessionsDir() {
  const configured = process.env.FX_SESSIONS_DIR?.trim()
  return configured ? configured : '<FX_HOME>/sessions'
}

/** Print a delete plan, and hold the delete until the user types yes. */
function askDelete(plan) {
  out(plan.line)
  if (plan.apply !== null) pending = { kind: 'delete', apply: plan.apply }
}

/** One session id per group+bot, created with agent.newSessionId() on first use. */
async function sessionIdFor(group, bot) {
  const existing = data.getSessionId(group, bot)
  if (existing) return { sessionId: existing, created: false }
  const sessionId = await getAgent(bot).newSessionId()
  data.setSessionId(group, bot, sessionId)
  return { sessionId, created: true }
}

/**
 * Ask on the REPL line before a writer tool runs, and decide the store row
 * so the window card for the same ask goes away. Say yes or no; anything
 * else denies. The next typed line answers: while a turn runs, the prompt
 * loop is inside `promptBot`, so this wait ends on the next line read.
 */
function askApprovalLine(approval) {
  return new Promise((resolve) => {
    replApproval = { approval, resolve }
    out(`\n[approval] ${approval.bot} wants ${approval.name}: ${approvalText(approval.name, approval.args)}`)
    out('type yes to allow once, or no to deny:')
  })
}

/** Answer the waiting REPL ask; true when one was waiting. */
function answerApprovalLine(allow) {
  if (!replApproval) return false
  const ask = replApproval
  replApproval = null
  data.decideApproval(ask.approval.id, allow ? 'allowed' : 'denied')
  ask.resolve(allow)
  return true
}

async function promptBot(group, bot, message, run = {}) {
  const turnId = typeof run.turnId === 'string' && run.turnId !== '' ? run.turnId : newTurnId()
  const rows = [{ group, bot }]
  // The store row is what the delete guards read, here and in the window.
  // It is touched on a timer so a long, quiet turn never reads as stale,
  // and removed in the finally below however the turn ends.
  try { data.startRunningTurn({ group, bot, turnId }) } catch { /* an older store */ }
  const timer = setInterval(() => {
    try { data.touchRunningTurn({ group, bot, turnId }) } catch { /* a closed store */ }
  }, 60_000)
  timer.unref?.()
  replTurn = { turnId, rows, timer }
  try { return await promptBotInner(group, bot, message, { ...run, turnId }) } finally {
    clearInterval(timer)
    if (replTurn?.turnId === turnId) replTurn = null
    try { data.endRunningTurn({ group, bot, turnId }) } catch { /* a closed store */ }
  }
}

async function promptBotInner(group, bot, message, run = {}) {
  checkGroup(group)
  const botRow = checkBot(bot)
  last = { group, bot }
  const turnId = typeof run.turnId === 'string' && run.turnId !== '' ? run.turnId : newTurnId()

  const { sessionId, created } = await sessionIdFor(group, bot)
  if (created) out(`[session created for ${group}/${bot}: ${sessionId}]`)

  // The row was read at the start of this turn, so an edit shows up at once.
  const options = sessionOptionsFor(botRow, group, process.env, turnId)
  const session = getAgent(bot).session(sessionId, options)
  const model = resolvedModel(botRow)
  data.appendMessage(group, `you:${bot}`, message, turnId)

  out(`\n${bot}@${group}>`)
  // The block goes on top of the prompt, then the message unchanged. Built from
  // this turn's rows, so every mode gets it and a one-bot turn gets none.
  const turn = session.prompt(replyPrompt({ data, group, turnId, message }))
  logEvent('turn_start', `session=${sessionId} messageId=${turn.messageId} bot=${bot} model=${model}`, {})
  let reply = ''
  let toolCalls = 0
  // One line per turn for the streamed text, not one line per token.
  const deltas = { text: { count: 0, chars: 0 }, reasoning: { count: 0, chars: 0 } }
  try {
    for await (const event of turn) {
      if (event.type === 'text_delta') {
        reply += event.delta
        stdout.write(event.delta)
        deltas.text.count += 1
        deltas.text.chars += event.delta.length
      } else if (event.type === 'reasoning_delta') {
        deltas.reasoning.count += 1
        deltas.reasoning.chars += event.delta.length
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
  try { data.recordUsage({ bot, group, model, usage: result.usage }) } catch { /* usage is best-effort */ }
  stdout.write('\n')
  logDeltaSummary(deltas, {})
  logEvent('turn_end', `stopReason=${result.stopReason} bot=${bot} model=${model}`, {})
  if (result.stopReason === 'error') {
    logEvent('error', `message=${result.error?.message ?? 'unknown error'}`, {})
    out(`[turn error: ${result.error?.message ?? 'unknown error'}]`)
  }
  if (toolCalls === 0) {
    logNoToolCall(lastRequest() ?? { model, stream: 'unknown' }, {})
  }

  if (reply.trim() !== '') data.appendMessage(group, bot, reply, turnId)
}

/** A plain :post <group> <message>, following the group's reply mode. */
async function postToGroup(groupName, message) {
  const group = checkGroup(groupName)
  const members = data.listMembers(group.name).map((row) => row.bot)
  const targets = replyTargets({ adminBot: group.adminBot, replyMode: group.replyMode, members })

  if (targets.length === 0) {
    out(`Group ${group.name} has no members.`)
    return
  }
  if ((group.replyMode === 'all' || group.replyMode === 'chain') && targets.length > 1) {
    out(askLine(targets))
    pending = { kind: 'post', group: group.name, bots: targets, message }
    return
  }
  await sendTurn(group.name, targets, message)
}

/** One turn: the bots run in order with one id, so each reads the earlier replies. */
async function sendTurn(group, bots, message) {
  await runTurn({
    group,
    bots,
    message,
    prompt: (bot, { turnId }) => promptBot(group, bot, message, { turnId }),
  })
}

async function sendToMany({ group, bots, message }) {
  await sendTurn(group, bots, message)
}

function memory(botName, query) {
  const bot = checkBot(botName)
  const group = last && data.groupsForBot(bot.name).includes(last.group) ? last.group : null
  const notes = data.searchMemories({ bot: bot.name, group, query, limit: 20 })
  out('')
  if (notes.length === 0) {
    out(`no notes for ${bot.name}${group ? ` in ${group}` : ''}${query ? ` matching "${query}"` : ''}`)
    out('')
    return
  }
  out(`${bot.name} notes${group ? ` with ${group}` : ''}:`)
  for (const note of notes) {
    out(`  [${note.createdAt}] ${note.group ? `(${note.group}) ` : '(private) '}${note.text}`)
  }
  out('')
}

function newBot(name) {
  if (typeof name !== 'string' || name.trim() === '') throw new Error('Usage: :newbot <name>')
  const bot = data.createBot({ name: name.trim(), instructions: defaultInstructions(name.trim()), model: null })
  out(`created bot ${bot.name} with model FX_MODEL and default instructions. Add it to a group from a bot, or with manage_group.`)
}

function newGroup(name) {
  if (typeof name !== 'string' || name.trim() === '') throw new Error('Usage: :newgroup <name>')
  const bots = data.listBots()
  if (bots.length === 0) throw new Error('create a bot first with :newbot <name>')
  const admin = last && bots.some((bot) => bot.name === last.bot) ? last.bot : bots[0].name
  const group = data.createGroup({ name: name.trim(), adminBot: admin, replyMode: 'admin' })
  out(`created group ${group.name} with ${group.adminBot} as admin, reply mode ${group.replyMode}.`)
}

async function history(group, bot) {
  checkGroup(group)
  checkBot(bot)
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
  const calls = data.toolCallsForBot(group, bot, 100)
  for (const call of calls) {
    const args = call.args.length > 120 ? `${call.args.slice(0, 119)}…` : call.args
    out(`[${call.createdAt}] tool ${bot} ${call.name}(${args}) -> ${call.ok ? 'ok' : 'refused'}`)
  }
  out('')
}

async function handle(line) {
  const text = line.trim()
  if (text === '') return

  // A tool approval outranks every other line: yes or no decides it.
  if (replApproval && (text === 'yes' || text === 'no')) {
    answerApprovalLine(text === 'yes')
    return
  }

  if (pending) {
    const job = pending
    pending = null
    if (!isYes(text)) {
      out('Cancelled.')
      return
    }
    if (job.kind === 'delete') out(job.apply())
    else await sendToMany(job)
    return
  }

  if (!text.startsWith(':')) {
    if (!last) {
      out('No bot used yet. Use :post <group> <message> first.')
      return
    }
    await promptBot(last.group, last.bot, text)
    return
  }

  const [command, ...rest] = text.split(/\s+/)
  switch (command) {
    case ':list':
      await list()
      break
    case ':bots':
      listBots()
      break
    case ':groups':
      listGroups()
      break
    case ':post': {
      const [group, ...words] = rest
      if (!group || words.length === 0) {
        out('Usage: :post <group> <message> or :post <group> <bot> <message>')
        return
      }
      // A known bot in the second place is a direct call; anything else is the message.
      const direct = words.length > 1 && isName(words[0]) && data.getBot(words[0]) !== null
      if (direct) {
        await promptBot(group, words[0], words.slice(1).join(' '))
      } else {
        await postToGroup(group, words.join(' '))
      }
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
    case ':memory': {
      const [bot, ...words] = rest
      if (!bot) {
        out('Usage: :memory <bot> [query]')
        return
      }
      memory(bot, words.join(' '))
      break
    }
    case ':pin': {
      const [bot, ...words] = rest
      if (!bot || words.length === 0) { out('Usage: :pin <bot> <note text>'); break }
      out(pinMemoryNote(data, bot, words.join(' '), true))
      break
    }
    case ':forget': {
      const [bot, ...words] = rest
      if (!bot || words.length === 0) { out('Usage: :forget <bot> <note text>'); break }
      out(forgetMemoryNote(data, bot, words.join(' ')))
      break
    }
    case ':undo': {
      const bot = rest[0]
      if (!bot) { out('Usage: :undo <bot>'); break }
      out(undoMemoryNote(data, bot))
      break
    }
    case ':newbot':
      newBot(rest[0])
      break
    case ':newgroup':
      newGroup(rest[0])
      break
    case ':add': {
      const [group, bot] = rest
      if (!group || !bot) {
        out('Usage: :add <group> <bot>')
        return
      }
      out(addMember(data, group, bot))
      break
    }
    case ':remove': {
      const [group, bot] = rest
      if (!group || !bot) {
        out('Usage: :remove <group> <bot>')
        return
      }
      out(removeMember(data, group, bot))
      break
    }
    case ':mode': {
      const [group, mode] = rest
      if (!group || !mode) {
        out('Usage: :mode <group> admin|all|chain')
        return
      }
      out(setMode(data, group, mode))
      break
    }
    case ':admin': {
      const [group, bot] = rest
      if (!group || !bot) {
        out('Usage: :admin <group> <bot>')
        return
      }
      out(setAdmin(data, group, bot))
      break
    }
    case ':main': {
      const bot = rest[0]
      if (!bot) {
        out('Usage: :main <bot>')
        return
      }
      out(setMainBot(data, bot))
      break
    }
    case ':dupbot': {
      const bot = rest[0]
      if (!bot) {
        out('Usage: :dupbot <bot>')
        return
      }
      out(duplicateBot(data, bot))
      break
    }
    case ':rmbot': {
      const bot = rest[0]
      if (!bot) {
        out('Usage: :rmbot <bot>')
        return
      }
      askDelete(deleteBotPlan(data, bot, { sessions: sessionsDir() }))
      break
    }
    case ':rmgroup': {
      const group = rest[0]
      if (!group) {
        out('Usage: :rmgroup <group>')
        return
      }
      askDelete(deleteGroupPlan(data, group))
      break
    }
    case ':schedules':
      out(listSchedules(data))
      break
    case ':perms': {
      const [group, bot, tool, effect] = rest
      if (rest.length === 0) out(listPermissions(data))
      else if (rest.length === 1) out(listPermissions(data, group))
      else if (rest.length === 4) out(setPermission(data, group, bot, tool, effect))
      else out('Usage: :perms [group] or :perms <group> <bot|*> <tool|*> ask|allow|deny')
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
    if (replTurn) {
      for (const row of replTurn.rows) {
        try { data.endRunningTurn({ ...row, turnId: replTurn.turnId }) } catch { /* a closed store */ }
      }
      replTurn = null
    }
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

  approvals.setWait((approval) => askApprovalLine(approval))
  // A turn runs inside the line loop below, so the next typed line cannot
  // reach `handle` while a turn waits on an approval. Read lines into a
  // queue instead: `handle` consumes them in order, and an approval line
  // typed during a turn is answered at once by the loop that reads it.
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    const queue = []
    let wake = null
    let ended = false
    rl.on('line', (line) => {
      // An approval waits for yes/no while its turn is still running in
      // `handle`, so answer it here, before queueing anything else.
      const text = line.trim()
      if (replApproval && (text === 'yes' || text === 'no')) {
        answerApprovalLine(text === 'yes')
        return
      }
      queue.push(line)
      if (wake) { const w = wake; wake = null; w() }
    })
    rl.on('close', () => { ended = true; if (wake) { const w = wake; wake = null; w() } })
    while (true) {
      if (queue.length === 0) {
        if (ended) break
        await new Promise((resolve) => { wake = resolve })
        continue
      }
      const line = queue.shift()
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
