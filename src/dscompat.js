// The compatibility layer for the vendored DS-Bot window.
//
// The window speaks one small channel: `POST /api/bot` with `{endpoint, payload}`,
// a live feed at `GET /api/bot/feed`, and a Session follow at `GET /api/bot/session`.
// This module answers those calls from the fx-bot store and the libfx reply engine.
// It does not use DS Bot's backend or DeepSeek Harness.

import { approvalCard } from './approvals.js'
import { newTurnId } from './context.js'
import { defaultInstructions } from './data.js'
import { replyTargets } from './reply.js'
import { resolvedModel } from './team.js'

const COLOR_COUNT = 8
const COLORS = ['#7c5cff', '#0f9d8a', '#d4772b', '#2f6fdb', '#c2456b', '#6b8e23', '#8e44ad', '#0e8a9e']
const ITEM_LIMIT = 200

function fail(code, message) {
  const error = new Error(message ?? code)
  error.code = code
  return error
}

function colorFor(name) {
  let hash = 2166136261
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return COLORS[hash % COLOR_COUNT]
}

function ms(value) {
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : Date.now()
}

/** `dm-<bot>` holds one bot's own chat rows; its name fits the store's name rule. */
export function dmGroupName(bot) {
  return `dm-${bot}`
}

function sessionKey(kind, name) {
  return `${kind}:${name}`
}

export function parseSessionKey(value) {
  if (typeof value !== 'string') return null
  const at = value.indexOf(':')
  if (at <= 0) return null
  const kind = value.slice(0, at)
  const name = value.slice(at + 1)
  if (name === '' || (kind !== 'room' && kind !== 'dm')) return null
  return { kind, name }
}

function previewOf(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat
}


/** A bot's notes for its details panel: its own and the ones shared with its groups. */
function botNotes(data, bot) {
  const seen = new Set()
  const out = []
  const own = data.searchMemories({ bot, group: null, limit: 20 })
  for (const note of own) { seen.add(note.id); out.push(note) }
  for (const group of data.groupsForBot(bot)) {
    for (const note of data.searchMemories({ bot, group, limit: 10 })) {
      if (note.group !== null && !seen.has(note.id)) { seen.add(note.id); out.push(note) }
    }
  }
  return out.sort((a, b) => b.id - a.id).slice(0, 20).map((note) => ({
    id: note.id, text: note.text, group: note.group, tags: note.tags, createdAt: note.createdAt,
  }))
}

/** One bot entry in the roster, in the shape the window reads. */
function botEntry(data, bot) {
  const group = dmGroupName(bot.name)
  const row = data.getGroup(group) ? data.messageRows(group, { limit: 1 }).at(-1) : undefined
  return {
    id: bot.name,
    name: bot.name,
    model: resolvedModel(bot),
    ownModel: bot.model ?? null,
    instructions: bot.instructions,
    notes: botNotes(data, bot.name),
    sessionId: sessionKey('dm', bot.name),
    parts: [],
    color: colorFor(bot.name),
    avatar: { shape: 'circle', color: colorFor(bot.name) },
    unread: 0,
    lastAt: row ? ms(row.createdAt) : 0,
    preview: row ? previewOf(row.text) : '',
  }
}

/** One group entry in the roster, in the shape the window reads. */
function roomEntry(data, group) {
  const rows = data.messageRows(group.name, { limit: 1 })
  const last = rows.at(-1)
  const members = data.listMembers(group.name).map((row) => row.bot)
  return {
    id: group.name,
    name: group.name,
    admin: group.adminBot,
    members,
    sessionId: sessionKey('room', group.name),
    ownParts: [],
    parts: [],
    mode: group.replyMode,
    color: colorFor(group.name),
    avatar: { shape: 'circle', color: colorFor(group.name) },
    unread: 0,
    lastAt: last ? ms(last.createdAt) : 0,
    preview: last ? previewOf(last.text) : '',
  }
}

/**
 * The `turns` map the status line reads, from the compat layer's raw turn
 * records (one per group, `dm-<bot>` for an own chat) plus the approvals
 * waiting right now: a bot with a pending ask is `waiting`, whatever phase
 * its last progress said, and the ask's tool is the one it waits on.
 */
export function buildTurnMap(data, turns = {}) {
  const approvals = data.pendingApprovals().map(approvalCard)
  const turnMap = {}
  for (const [group, turn] of Object.entries(turns ?? {})) {
    const waitingByBot = new Map(approvals.filter((row) => (row.roomId ?? `dm-${row.botId}`) === group).map((row) => [row.botId, row.tool]))
    turnMap[group] = {
      groupId: group,
      turnId: turn.turnId,
      mode: turn.mode,
      phase: turn.phase,
      next: turn.next,
      bots: (turn.bots ?? []).map((entry) => {
        const tool = waitingByBot.get(entry.botId) ?? entry.tool
        return {
          botId: entry.botId,
          phase: entry.phase,
          tool: typeof tool === 'string' && tool !== '' ? tool : null,
          waiting: waitingByBot.has(entry.botId),
        }
      }),
    }
  }
  return turnMap
}

/**
 * The whole roster, as `POST api/bot {endpoint:'state'}` returns it. Pending
 * approvals ride along as `work`, the shape the window already draws cards
 * from: group cards in the header island and member rows, own-chat cards in
 * the transcript tail. A `dm-<bot>` group is the bot's own chat, so it
 * carries no room id there.
 *
 * `turns` (new key, additive) is the turn progress the status line under the
 * user's message reads: one entry per group (or `dm-<bot>` group) with a turn
 * running — `{ groupId, turnId, mode, phase, bots: [{ botId, phase, tool,
 * waiting }] }`. `bots` lists the targets still to answer, the working one
 * first. A bot that failed carries `phase: 'error'`; a cleared turn leaves
 * the map, so an old window that ignores `turns` keeps working.
 */
export function statePayload(data, revision = 1, turns = {}) {
  const bots = data.listBots().map((bot) => botEntry(data, bot))
  const rooms = data.listGroups()
    .filter((group) => !group.name.startsWith('dm-'))
    .map((group) => roomEntry(data, group))
  const approvals = data.pendingApprovals().map(approvalCard)
  const roomWork = {}
  for (const row of approvals) {
    if (!row.roomId) continue
    roomWork[row.roomId] ??= []
    roomWork[row.roomId].push({ botId: row.botId })
  }
  const turnMap = buildTurnMap(data, turns)
  return {
    revision,
    liveKey: `fx-${revision}`,
    workspaceId: null,
    mainBotId: bots[0]?.id ?? null,
    mainBotIds: [],
    bots,
    rooms,
    work: { bots: {}, rooms: roomWork, approvals, turns: turnMap },
    turns: turnMap,
    agents: [],
    sections: [],
    privateArchives: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    resolvedViews: {},
    closedCards: {},
    btwCards: {},
    sideChats: {},
    secrets: [],
    secretStore: {},
    capabilities: [],
    capabilityStatuses: {},
    phone: null,
    secretRequests: {},
    connectorRequests: {},
    mailRequests: {},
    imStatus: {},
    imVia: {},
    apiVia: {},
    memoryReviews: {},
    learning: {},
    learningSettled: {},
    botTails: {},
    inbox: null,
    plugins: null,
    models: [],
    defaultModel: null,
    modelsKey: 'fx-models',
    prefs: {},
    ready: true,
  }
}

function uniqueUserRows(rows) {
  const seen = new Set()
  const out = []
  for (const row of rows) {
    if (!row.author.startsWith('you:')) {
      out.push(row)
      continue
    }
    const key = row.turnId ?? `id:${row.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  return out
}

/** The group log as `room-chat` items, oldest first. */
export function roomChatPage(data, groupName, { limit = ITEM_LIMIT } = {}) {
  const group = data.getGroup(groupName)
  if (!group) throw fail('bot/not-found', `no such group "${groupName}"`)
  const rows = uniqueUserRows(data.messageRows(groupName, { limit }))
  const items = []
  for (const row of rows) {
    const time = ms(row.createdAt)
    if (row.author.startsWith('you:')) {
      items.push({
        id: `u${row.id}`,
        kind: 'user',
        text: row.text,
        time,
        sessionId: sessionKey('room', groupName),
        durable: true,
        seq: row.id,
      })
    } else {
      items.push({
        id: `b${row.id}`,
        kind: 'bot',
        botId: row.author,
        name: row.author,
        color: colorFor(row.author),
        text: row.text,
        time,
        sessionId: sessionKey('room', groupName),
        seq: row.id,
      })
    }
  }
  return {
    items,
    cursor: null,
    tip: { sessionId: sessionKey('room', groupName) },
    incremental: false,
  }
}

/**
 * One bot's own chat as session events: the same DSH event names the vendored
 * transcript reads, built from fx-bot message rows and tool calls.
 */
export function sessionEvents(data, bot, { limit = ITEM_LIMIT } = {}) {
  const group = dmGroupName(bot)
  if (!data.getGroup(group)) return { events: [], turns: 0 }
  const rows = uniqueUserRows(data.messageRows(group, { limit }))
  const byTurn = new Map()
  for (const row of rows) {
    const key = row.turnId ?? `id:${row.id}`
    if (!byTurn.has(key)) byTurn.set(key, [])
    byTurn.get(key).push(row)
  }
  const events = []
  let seq = 0
  let turn = 0
  for (const [turnId, turnRows] of byTurn) {
    turn += 1
    const first = turnRows[0]
    events.push({
      seq: seq++,
      type: 'turn/start',
      time: ms(first.createdAt),
      data: { turn },
    })
    for (const row of turnRows) {
      if (!row.author.startsWith('you:')) continue
      events.push({
        seq: seq++,
        type: 'user/message',
        time: ms(row.createdAt),
        data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: row.text }] },
      })
    }
    const calls = turnId ? data.toolCallsForTurn(group, turnId) : []
    const callBlocks = calls.map((call, index) => {
      let args
      try { args = JSON.parse(call.args) } catch { args = call.args }
      return { id: `call-${turnId}-${index}`, type: 'tool-call', name: call.name, arguments: args, call }
    })
    events.push({ seq: seq++, type: 'step/start', time: ms(turnRows.at(-1).createdAt), data: { turn, step: 0 } })
    for (const row of turnRows) {
      if (row.author.startsWith('you:')) continue
      const content = [
        ...callBlocks.map((block) => ({ id: block.id, type: block.type, name: block.name, arguments: block.arguments })),
        { type: 'text', text: row.text },
      ]
      events.push({
        seq: seq++,
        type: 'assistant/message',
        time: ms(row.createdAt),
        data: { turn, step: 0, message: { content } },
      })
    }
    for (const block of callBlocks) {
      events.push({
        seq: seq++,
        type: 'tool/result',
        time: ms(block.call.createdAt),
        data: {
          turn,
          step: 0,
          message: {
            source: { callId: block.id },
            content: [{ type: 'text', text: block.call.ok ? 'ok' : 'failed' }],
            isError: block.call.ok !== true,
          },
        },
      })
    }
    events.push({ seq: seq++, type: 'step/end', time: ms(turnRows.at(-1).createdAt), data: { turn, step: 0 } })
    events.push({
      seq: seq++,
      type: 'turn/end',
      time: ms(turnRows.at(-1).createdAt),
      data: { turn, reason: { kind: 'completed' } },
    })
  }
  return { events, turns: turn }
}

function snapshotFrame(sessionId, events) {
  return {
    type: 'snapshot',
    header: { id: sessionId },
    cursor: events.length === 0 ? -1 : events.at(-1).seq,
    hasMore: false,
    records: events.map((event) => ({ event })),
    projections: { asOfSeq: events.length === 0 ? -1 : events.at(-1).seq },
  }
}

function mentionTargets(members, text) {
  const named = new Set()
  const re = /@([a-z0-9][a-z0-9_-]{0,31})/gi
  let match
  while ((match = re.exec(text)) !== null) {
    const name = members.find((bot) => bot.toLowerCase() === match[1].toLowerCase())
    if (name) named.add(name)
  }
  return named.size > 0 ? members.filter((bot) => named.has(bot)) : null
}

/**
 * The window-facing service. `run` is the same async reply generator the plain
 * page uses; `change` wakes anything that reads the roster revision.
 */
export function createCompat({ data, run, onRevision = () => {}, approvals = null }) {
  let revision = 1
  let idle = Promise.resolve()
  const listeners = new Set()
  const feedListeners = new Set()
  const turnListeners = new Set()
  // Turn progress per group id (`dm-<bot>` for an own chat), in run order.
  // `bots` keeps every target until it answers; the first entry is the one
  // whose turn it is. A failed bot stays one beat as phase 'error'.
  const turns = new Map()

  const bump = () => {
    revision += 1
    onRevision(revision)
  }

  const emitFeed = (event, payload) => {
    for (const send of feedListeners) {
      try { send(event, payload) } catch { /* a closed stream */ }
    }
  }

  // Plain-page subscribers hear the same change a state pull would: one
  // `turn` event per change, the map as it stands (with waiting derived
  // from the approvals waiting right now, like `state` shows).
  const emitTurn = () => {
    const snapshot = buildTurnMap(data, Object.fromEntries(turns))
    for (const fn of turnListeners) {
      try { fn(snapshot) } catch { /* a closed stream */ }
    }
  }

  // Wake the window when an ask appears or is answered, so the card shows
  // (or goes) at once. The feed also carries 'live', which the window reads
  // as "pull state again"; a revision bump makes that pull take the new work.
  const noteApproval = () => {
    bump()
    emitFeed('live', {})
    emitTurn()
  }
  if (approvals) approvals.onChanged = noteApproval

  // The status line wakes the same way an approval does: bump the revision
  // so the next `state` pull takes the new `turns`, and carry `live` on the
  // feed so the window pulls without waiting for anything else.
  const noteProgress = () => {
    bump()
    emitFeed('live', {})
    emitTurn()
  }

  function applyProgress(status) {
    if (!status || typeof status !== 'object') return
    const { group, bot, turnId, phase } = status
    if (typeof group !== 'string' || group === '' || typeof bot !== 'string' || bot === '') return
    const current = turns.get(group)
    if (!current || current.turnId !== turnId) return
    const entry = current.bots.find((item) => item.botId === bot)
    if (!entry) return
    if (phase === 'tool') {
      entry.phase = 'tool'
      entry.tool = typeof status.tool === 'string' && status.tool !== '' ? status.tool : null
    } else if (phase === 'error') {
      entry.phase = 'error'
      entry.tool = null
      current.phase = 'error'
    } else {
      entry.phase = 'thinking'
      entry.tool = null
      if (current.phase === 'error') current.phase = 'thinking'
    }
    noteProgress()
  }

  const emitSession = (sessionId, event) => {
    for (const send of listeners) {
      if (send.sessionId !== sessionId) continue
      try { send.write(event) } catch { /* a closed stream */ }
    }
  }

  const appendSessionEvent = (sessionId, event) => {
    for (const send of listeners) {
      if (send.sessionId !== sessionId) continue
      try {
        send.write({ type: 'event', event })
        send.cursor = event.seq
      } catch { /* a closed stream */ }
    }
  }

  function ensureDmGroup(bot) {
    const group = dmGroupName(bot)
    if (data.getGroup(group)) return group
    data.createGroup({ name: group, adminBot: bot, replyMode: 'admin' })
    return group
  }

  function storeError(error) {
    const message = error?.message ?? String(error)
    if (/no such (bot|group)/.test(message)) return fail('bot/not-found', message)
    if (/already exists/.test(message)) return fail('bot/refused', message)
    return fail('bot/invalid', message)
  }

  function botNameOf(value) {
    return typeof value === 'string' ? value.trim() : ''
  }

  function createBot(body) {
    const name = botNameOf(body.name)
    if (name === '') throw fail('bot/invalid', 'bot name must not be empty')
    const given = typeof body.instructions === 'string' && body.instructions.trim() !== ''
      ? body.instructions
      : defaultInstructions(name)
    let bot
    try {
      bot = data.createBot({ name, instructions: given, model: body.model ?? null })
    } catch (error) { throw storeError(error) }
    return botEntry(data, bot)
  }

  function updateBot(body) {
    const id = botNameOf(body.id)
    if (id === '') throw fail('bot/invalid', 'bot id must not be empty')
    const changes = {}
    if (typeof body.name === 'string') {
      if (body.name.trim() === '') throw fail('bot/invalid', 'bot name must not be empty')
      changes.name = body.name.trim()
    }
    if (body.instructions !== undefined) {
      if (typeof body.instructions !== 'string') throw fail('bot/invalid', 'instructions must be a string')
      changes.instructions = body.instructions
    }
    if (Object.hasOwn(body, 'model')) changes.model = body.model === '' ? null : body.model
    let bot
    try {
      bot = data.updateBot(id, changes)
    } catch (error) { throw storeError(error) }
    bump()
    emitFeed('roster', {})
    return botEntry(data, bot)
  }

  function deriveGroupName(members, admin) {
    const base = members[0] ?? admin ?? 'group'
    const clean = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
    const stem = clean === '' ? 'group' : clean
    let candidate = stem
    let n = 2
    while (data.getGroup(candidate)) {
      const suffix = `-${n}`
      candidate = `${stem.slice(0, 32 - suffix.length)}${suffix}`
      n += 1
    }
    return candidate
  }

  function createRoom(body) {
    const members = Array.isArray(body.members) ? body.members.map(botNameOf).filter(Boolean) : []
    const admin = botNameOf(body.admin) || members[0] || ''
    if (admin === '') throw fail('bot/invalid', 'a group needs an admin bot')
    const typed = botNameOf(body.name)
    // A name the user typed must be free; only a derived one is made unique.
    if (typed !== '' && data.getGroup(typed)) throw fail('bot/refused', `group "${typed}" already exists`)
    let group
    try {
      group = data.createGroup({
        name: typed === '' ? deriveGroupName(members, admin) : typed,
        adminBot: admin,
        replyMode: body.replyMode === 'admin' || body.replyMode === 'all' || body.replyMode === 'chain' ? body.replyMode : 'admin',
      })
      for (const bot of members) {
        if (bot !== admin) data.addMember(group.name, bot)
      }
    } catch (error) { throw storeError(error) }
    bump()
    emitFeed('roster', {})
    return roomEntry(data, group)
  }

  function updateRoom(body) {
    const id = botNameOf(body.id)
    if (id === '') throw fail('bot/invalid', 'room id must not be empty')
    const changes = {}
    if (typeof body.name === 'string') {
      if (body.name.trim() === '') throw fail('bot/invalid', 'group name must not be empty')
      changes.name = body.name.trim()
    }
    if (body.admin !== undefined) changes.adminBot = botNameOf(body.admin)
    if (Array.isArray(body.add)) changes.add = body.add.map(botNameOf).filter(Boolean)
    if (Array.isArray(body.remove)) changes.remove = body.remove.map(botNameOf).filter(Boolean)
    if (body.mode !== undefined) changes.replyMode = body.mode
    if (body.replyMode !== undefined) changes.replyMode = body.replyMode
    let group
    try {
      group = data.updateGroup(id, changes)
    } catch (error) { throw storeError(error) }
    bump()
    emitFeed('roster', {})
    return roomEntry(data, group)
  }

  function startTurn({ group, bots, text, onReply = null, onComplete = null }) {
    const turnId = newTurnId()
    for (const bot of bots) data.appendMessage(group, `you:${bot}`, text, turnId)
    const groupRow = data.getGroup(group)
    const mode = groupRow?.replyMode ?? 'admin'
    turns.set(group, {
      turnId,
      mode,
      phase: 'thinking',
      next: bots.slice(),
      bots: bots.map((bot) => ({ botId: bot, phase: 'thinking', tool: null })),
    })
    noteProgress()
    const task = (async () => {
      const replied = new Set()
      try {
        for await (const reply of run({ group, bots, message: text, turnId, onProgress: applyProgress })) {
          replied.add(reply.bot)
          const current = turns.get(group)
          if (current && current.turnId === turnId) {
            if (reply.error) {
              // A failed bot's entry stays, as its error line, until the
              // turn ends (the finally block keeps just the failed entries
              // in the map). Later bots still run and splice out as they
              // answer, so in all mode the error line sits beside their
              // progress instead of replacing it.
              const failedEntry = current.bots.find((entry) => entry.botId === reply.bot)
              if (failedEntry) {
                failedEntry.phase = 'error'
                failedEntry.tool = null
              }
              current.phase = 'error'
              current.next = current.next.filter((bot) => bot !== reply.bot)
            } else {
              const done = current.bots.findIndex((entry) => entry.botId === reply.bot)
              if (done >= 0) current.bots.splice(done, 1)
              current.next = current.next.filter((bot) => bot !== reply.bot)
              if (current.bots.length > 0 && current.phase !== 'error') current.phase = 'thinking'
            }
          }
          emitFeed('room', { roomId: group })
          noteProgress()
          const dm = bots.length === 1 ? ensureDmGroup(bots[0]) : null
          if (typeof onReply === 'function') {
            try { onReply(reply) } catch { /* a closed stream */ }
          }
          if (dm !== null && dm === group) {
            const events = sessionEvents(data, bots[0]).events
            const lastSeq = events.at(-1)?.seq ?? 0
            if (reply.text) {
              appendSessionEvent(sessionKey('dm', bots[0]), {
                seq: lastSeq,
                type: 'assistant/message',
                time: Date.now(),
                data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: reply.text }] } },
              })
            }
          }
        }
      } catch (error) {
        const current = turns.get(group)
        if (current && current.turnId === turnId && current.bots.length > 0) current.phase = 'error'
        emitFeed('error', { code: 'bot/error', message: error?.message ?? String(error) })
      } finally {
        // The record exactly as it stands at the end, and the bots that
        // never answered: the one completion a surface (the plain page's
        // reply stream) ends its wait on, so it fires once however the
        // turn ended. Snapshotted before any clear, so a cleared turn
        // still reports an empty, finished record.
        let final = null
        const current = turns.get(group)
        if (current && current.turnId === turnId) {
          const failed = current.phase === 'error' || current.bots.length > 0
          if (failed) {
            for (const entry of current.bots) entry.phase = 'error'
            current.phase = 'error'
            current.next = []
          } else {
            current.phase = 'done'
            current.next = []
          }
          final = buildTurnMap(data, { [group]: current })[group] ?? null
          if (!failed) turns.delete(group)
        }
        const unanswered = bots.filter((bot) => !replied.has(bot))
        bump()
        emitFeed('room', { roomId: group })
        noteProgress()
        if (typeof onComplete === 'function') {
          try { onComplete({ turnId, group, turn: final, bots: unanswered }) } catch { /* a closed stream */ }
        }
      }
    })()
    idle = idle.then(() => task).catch(() => {})
    return turnId
  }

  async function rpc(endpoint, payload) {
    const body = payload ?? {}
    switch (endpoint) {
      case 'state': {
        // The window only takes a full answer when the revision moved, so a save
        // that bumps must be visible here at once; `unchanged` never applies.
        const since = typeof body.since === 'number' ? body.since : -1
        return since === revision ? { revision, liveKey: `fx-${revision}`, unchanged: true } : statePayload(data, revision, Object.fromEntries(turns))
      }
      case 'room-chat': {
        const roomId = typeof body.roomId === 'string' ? body.roomId : ''
        return roomChatPage(data, roomId)
      }
      case 'send': {
        const key = parseSessionKey(body.sessionId)
        if (key === null) throw fail('bot/invalid', 'unknown session')
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (text === '') throw fail('bot/invalid', 'text must not be empty')
        if (key.kind === 'room') {
          const group = data.getGroup(key.name)
          if (!group) throw fail('bot/not-found', `no such group "${key.name}"`)
          const members = data.listMembers(group.name).map((row) => row.bot)
          const named = mentionTargets(members, text)
          const targets = named ?? replyTargets({ adminBot: group.adminBot, replyMode: group.replyMode, members })
          if (targets.length === 0) throw fail('bot/refused', 'the group has no members')
          startTurn({ group: group.name, bots: targets, text })
          return true
        }
        const bot = data.getBot(key.name)
        if (!bot) throw fail('bot/not-found', `no such bot "${key.name}"`)
        startTurn({ group: ensureDmGroup(bot.name), bots: [bot.name], text })
        return true
      }
      case 'approval-answer': {
        const id = Number(body.id)
        const choice = botNameOf(body.choice)
        if (!Number.isInteger(id) || (choice !== 'allow' && choice !== 'reject')) {
          throw fail('bot/invalid', 'approval and choice must be given')
        }
        if (!approvals) throw fail('bot/not-found', 'no approval is waiting')
        const done = approvals.answer(id, choice === 'allow')
        if (!done) throw fail('bot/not-found', `no pending approval ${id}`)
        return true
      }
      // The window's Stop button. fx-bot has no way to cancel a running turn, so this
      // answers true and the turn runs to its end (docs/web-ui-status.md).
      case 'stop-chat':
        return true
      case 'create-bot': {
        const bot = createBot(body)
        bump()
        emitFeed('roster', {})
        return bot
      }
      case 'update-bot':
        return updateBot(body)
      case 'create-room':
        return createRoom(body)
      case 'update-room':
        return updateRoom(body)
      default:
        throw fail('bot/not-found', `fx-bot does not serve "${endpoint}" yet`)
    }
  }

  function openFeed(res) {
    const send = (event, payload) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload ?? {})}\n\n`)
    }
    feedListeners.add(send)
    send('hello', { boot: 'fx', feedSeq: 0, resumed: false })
    const timer = setInterval(() => res.write(': keepalive\n\n'), 20_000)
    return () => {
      clearInterval(timer)
      feedListeners.delete(send)
    }
  }

  function openSession(res, sessionId) {
    const key = parseSessionKey(sessionId)
    if (key === null) return null
    let events = []
    if (key.kind === 'dm') {
      const bot = data.getBot(key.name)
      if (!bot) return null
      ensureDmGroup(bot.name)
      events = sessionEvents(data, bot.name).events
    } else if (key.kind === 'room') {
      events = []
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write('retry: 3000\n\n')
    res.write(`event: frame\ndata: ${JSON.stringify(snapshotFrame(sessionId, events))}\n\n`)
    const entry = {
      sessionId,
      cursor: events.length === 0 ? -1 : events.at(-1).seq,
      write(event) { res.write(`event: frame\ndata: ${JSON.stringify(event)}\n\n`) },
    }
    listeners.add(entry)
    const timer = setInterval(() => res.write(': keepalive\n\n'), 20_000)
    return () => {
      clearInterval(timer)
      listeners.delete(entry)
    }
  }

    return {
    rpc,
    openFeed,
    openSession,
    // The plain page reads the same turn progress through `/api/state` and
    // gets the same live `turn` feed events; both are additive.
    turnProgress: () => buildTurnMap(data, Object.fromEntries(turns)),
    subscribeTurns: (fn) => {
      turnListeners.add(fn)
      return () => turnListeners.delete(fn)
    },
    // A plain-page turn (`/simple`) runs through the same startTurn and
    // reports its replies back through `onReply`, ending exactly once
    // through `onComplete`; the caller resolves its reply stream from it
    // instead of running the engine a second time.
    startSimpleTurn: ({ group, bots, text, onReply, onComplete }) => startTurn({ group, bots, text, onReply, onComplete }),
    revision: () => revision,
    waitIdle: () => idle,
    close() {
      for (const send of feedListeners) send('error', { code: 'bot/stale', message: 'server closing' })
      feedListeners.clear()
      listeners.clear()
      turnListeners.clear()
      turns.clear()
      // Closing the window process denies every waiter, so no turn hangs
      // forever on a dead process. The pending rows stay in the store, so
      // the next start shows them again; a turn in this process ends.
      if (approvals) approvals.close()
    },
  }
}
