// The compatibility layer for the vendored DS-Bot window.
//
// The window speaks one small channel: `POST /api/bot` with `{endpoint, payload}`,
// a live feed at `GET /api/bot/feed`, and a Session follow at `GET /api/bot/session`.
// This module answers those calls from the fx-bot store and the libfx reply engine.
// It does not use DS Bot's backend or DeepSeek Harness.

import { approvalCard } from './approvals.js'
import { botDeleteRefusal, groupDeleteRefusal, lastGroupRefusal } from './delete-guards.js'
import { newTurnId } from './context.js'
import { defaultInstructions } from './data.js'
import { replyTargets } from './reply.js'
import { resolvedModel } from './team.js'
import { statSync, readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, extname, join, relative, sep } from 'node:path'
import { resolveInside } from './workdir.js'
import { settingsView } from './settings-view.js'
import { createHash, randomBytes } from 'node:crypto'
import { patchAppearance, readAppearance, cleanTheme, cleanBackground, AppearanceError, IMAGE_ID } from '../web/ds-bot/src/shared/appearance.js'
import { BUILT_IN_THEMES } from '../web/ds-bot/src/shared/theme-palette.js'

const COLOR_COUNT = 8
const COLORS = ['#7c5cff', '#0f9d8a', '#d4772b', '#2f6fdb', '#c2456b', '#6b8e23', '#8e44ad', '#0e8a9e']
const ITEM_LIMIT = 200
const MAX_FILE_BYTES = 256 * 1024
const EARLIER_PAGE = 50
const SESSION_PAGE = 40
const MAX_STAGE_BYTES = 16 * 1024 * 1024
const MAX_STAGE_BATCH_BYTES = 64 * 1024 * 1024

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

/** The window id of a bot or a room: prefixed, so a bot and a room never share one. */
export function botIdOf(name) {
  return `bot:${name}`
}

export function roomIdOf(name) {
  return `room:${name}`
}

/** The plain name inside a prefixed window id, or the value itself when it carries no prefix. */
export function plainRoomNameOf(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  const key = parseSessionKey(text)
  if (key !== null) return key.kind === 'dm' ? dmGroupName(key.name) : key.name
  return text.startsWith('room:') ? text.slice(5) : text
}

export function plainNameOf(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text.startsWith('bot:')) return text.slice(4)
  if (text.startsWith('room:')) return text.slice(5)
  return text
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
    id: botIdOf(bot.name),
    name: bot.name,
    model: resolvedModel(bot),
    ownModel: bot.model ?? null,
    main: bot.main === true,
    instructions: bot.instructions,
    notes: botNotes(data, bot.name),
    sessionId: sessionKey('dm', bot.name),
    parts: [],
    color: colorFor(bot.name),
    avatar: { shape: 'circle', color: colorFor(bot.name) },
    unread: 0,
    lastAt: row ? ms(row.createdAt) : 0,
    preview: row ? previewOf(row.text) : '',
    capabilities: [],
    computer: (() => { const c = data.getKv('computer', {}); const per = (c && typeof c === 'object' && c.bots && typeof c.bots === 'object') ? c.bots[bot.name] : null; return per && typeof per === 'object' ? per : { level: 'background', apps: {} } })(),
    packs: [],
    permissions: data.permissionsForBot(bot.name).map((rule) => ({
      scope: rule.scope, group: rule.group, bot: rule.bot, tool: rule.tool, effect: rule.effect,
    })),
  }
}

/** One group entry in the roster, in the shape the window reads. */
function roomEntry(data, group) {
  const rows = data.messageRows(group.name, { limit: 1 })
  const last = rows.at(-1)
  const members = data.listMembers(group.name).map((row) => row.bot)
  return {
    id: roomIdOf(group.name),
    name: group.name,
    admin: botIdOf(group.adminBot),
    members: members.map(botIdOf),
    sessionId: sessionKey('room', group.name),
    ownParts: [],
    parts: [],
    mode: group.replyMode,
    color: colorFor(group.name),
    avatar: { shape: 'circle', color: colorFor(group.name) },
    unread: 0,
    lastAt: last ? ms(last.createdAt) : 0,
    preview: last ? previewOf(last.text) : '',
    permissions: data.permissionsForGroup(group.name).filter((rule) => rule.scope === 'group').map((rule) => ({
      scope: rule.scope, group: rule.group, bot: rule.bot, tool: rule.tool, effect: rule.effect,
    })),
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
    const waitingByBot = new Map(approvals
      .filter((row) => (row.roomId ? plainRoomNameOf(row.roomId) : `dm-${plainNameOf(row.botId)}`) === group)
      .map((row) => [plainNameOf(row.botId), row.tool]))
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
function kvPrefs(data) { const v = data.getKv('prefs', {}); return v && typeof v === 'object' && !Array.isArray(v) ? v : {} }
function kvSecrets(data) { const v = data.getKv('secrets', []); return Array.isArray(v) ? v : [] }
function kvModels(data) {
  const v = data.getKv('models', null)
  if (Array.isArray(v) && v.length) return v
  const names = new Set()
  for (const bot of data.listBots()) { const m = bot.model; if (m) names.add(m) }
  const hasKey = typeof process.env.FX_MODEL === 'string' && process.env.FX_MODEL.trim() !== ''
  const out = [...names].map((ref) => ({ ref, name: ref, id: ref, provider: 'fx-bot', providerName: 'fx-bot', needsKey: !hasKey && !names.has(ref) ? false : false }))
  return out
}
function modelList(data, settings) {
  const view = settings ?? settingsView({ workDir: null })
  const names = new Set()
  for (const bot of data.listBots()) { const m = resolvedModel(bot); if (m) names.add(m) }
  if (view.defaultModel) names.add(view.defaultModel)
  const hasKey = typeof process.env.OPENAI_API_KEY === 'string' && process.env.OPENAI_API_KEY.trim() !== ''
  return [...names].map((ref) => ({ ref, name: ref, id: ref, label: ref, provider: 'fx-bot', providerName: 'fx-bot', needsKey: !hasKey }))
}
function apiPublic(token) {
  const { hash, ...rest } = token
  return rest
}
function apiState(data) {
  const v = data.getKv('api', null)
  const base = { enabled: false, host: '127.0.0.1', port: 17830, boundPort: null, openaiCompat: true, lanExposed: false, status: 'off', baseUrl: null, mcpUrl: null, openaiUrl: null, tokens: [] }
  if (!v || typeof v !== 'object') return base
  return { ...base, ...v, tokens: data.listApiTokens().map(apiPublic) }
}
function phoneState(data) {
  const OFF = 'wss://relay.dsbot.app/v1/link'
  const base = { mode: 'official', server: OFF, customServer: '', on: false, status: 'off', webSupported: true, tailscale: { useServe: true, servePort: 8443, localPort: 8789, publicUrl: '' }, ssh: { managed: false, target: '', sshPort: 22, identityFile: '', remoteBind: '127.0.0.1', remotePort: 8787, localPort: 8789, publicUrl: '', commands: { localForward: '', reverseForward: '' } }, phones: [], pairing: null }
  const v = data.getKv('phone', null)
  if (!v || typeof v !== 'object') return base
  return { ...base, ...v, tailscale: { ...base.tailscale, ...(v.tailscale ?? {}) }, ssh: { ...base.ssh, ...(v.ssh ?? {}) } }
}
function computerState(data) {
  const v = data.getKv('computer', null)
  return v && typeof v === 'object' ? v : { enabled: false }
}
function diagnosticsEntries(data) {
  const v = data.getKv('diagnosticsLog', [])
  return Array.isArray(v) ? v : []
}
function pushDiag(data, entry) {
  const list = diagnosticsEntries(data)
  list.push({ ...entry, time: entry.time ?? Date.now() })
  if (list.length > 500) list.splice(0, list.length - 500)
  data.setKv('diagnosticsLog', list)
  return list
}

export function statePayload(data, revision = 1, turns = {}) {
  const bots = data.listBots().map((bot) => botEntry(data, bot))
  const mainBot = bots.find((bot) => bot.main === true) ?? bots[0] ?? null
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
    mainBotId: mainBot?.id ?? null,
    mainBotIds: mainBot ? [mainBot.id] : [],
    bots,
    rooms,
    work: { bots: {}, rooms: roomWork, approvals, turns: turnMap },
    permissions: data.listPermissions().map((rule) => ({
      scope: rule.scope, group: rule.group, bot: rule.bot, tool: rule.tool, effect: rule.effect, createdAt: rule.createdAt,
    })),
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
    secrets: kvSecrets(data),
    capabilities: [],
    capabilityStatuses: {},
    imageLimits: {
      maxImageBytes: MAX_STAGE_BYTES,
      maxFileBytes: MAX_STAGE_BYTES,
      maxBatchBytes: MAX_STAGE_BATCH_BYTES,
      maxImagesPerMessage: 10,
      maxMessageImageBytes: MAX_STAGE_BATCH_BYTES,
      mediaTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
    },
    phone: data.getKv('phone', null),
    computer: data.getKv('computer', { enabled: false }),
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
    plugins: data.getKv('plugins', null),
    models: kvModels(data),
    defaultModel: kvPrefs(data).defaultBotModel ?? null,
    modelsKey: 'fx-models',
    prefs: kvPrefs(data),
    secretStore: data.getKv('secretStore', {}),
    api: data.getKv('api', null),
    connectors: data.getKv('connectors', []),
    im: data.getKv('im', []),
    deepseekServices: data.getKv('deepseekServices', null),
    localAgents: data.getKv('localAgents', null),
    chatBackgrounds: data.getKv('chatBackgrounds', {}),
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
  const part = data.currentPart(groupName)
  const rows = uniqueUserRows(data.messageRows(groupName, { limit, part }))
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
        botId: botIdOf(row.author),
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
    partIndex: part,
  }
}

/**
 * `earlier` for a bot's own chat: message rows as `bot` and `user` items,
 * one page older than the cursor. The cursor is {part:0, beforeSeq} plus a
 * `first` id, which is how the window reads a part's start. fx-bot has one
 * part per chat, so part is always 0. `startedAt` is the first row's time.
 */
export function earlierPage(data, sessionKeyValue, cursorIn) {
  const key = parseSessionKey(sessionKeyValue)
  if (key === null) throw fail('bot/invalid', 'unknown session')
  const group = key.kind === 'dm' ? dmGroupName(key.name) : key.name
  if (!data.getGroup(group)) throw fail('bot/not-found', `no such group "${group}"`)
  let before = null
  if (cursorIn && typeof cursorIn === 'object') {
    if (typeof cursorIn.beforeSeq === 'number' && Number.isFinite(cursorIn.beforeSeq)) before = Math.trunc(cursorIn.beforeSeq)
    else if (typeof cursorIn.first === 'number' && Number.isFinite(cursorIn.first)) before = Math.trunc(cursorIn.first)
  }
  let wantPart = null
  if (cursorIn && typeof cursorIn === 'object' && cursorIn.part !== undefined && cursorIn.part !== null) {
    const p = Math.trunc(Number(cursorIn.part))
    if (Number.isFinite(p) && p >= 0) wantPart = p
  }
  const current = data.currentPart(group)
  if (wantPart === null) wantPart = current
  const rows = uniqueUserRows(data.messageRows(group, { before, limit: EARLIER_PAGE, part: wantPart }))
  // A page that ends exactly at the oldest row has no next cursor.
  let next = null
  if (rows.length > 0) {
    const oldest = rows[0].id
    const probe = data.messageRows(group, { before: oldest, limit: 1, part: wantPart })
    if (probe.length > 0) next = { part: wantPart, beforeSeq: oldest, first: oldest }
  }
  const items = rows.map((row) => {
    const time = ms(row.createdAt)
    if (row.author.startsWith('you:')) {
      return { id: `u${row.id}`, kind: 'user', text: row.text, time, seq: row.id, sessionId: sessionKeyValue }
    }
    const item = {
      id: `b${row.id}`,
      kind: key.kind === 'dm' ? 'bot' : 'post',
      botId: botIdOf(row.author),
      name: row.author,
      color: colorFor(row.author),
      text: row.text,
      time,
      seq: row.id,
      sessionId: sessionKeyValue,
    }
    if (key.kind === 'dm') {
      item.texts = [row.text]
      item.turn = row.turnId ? 1 : row.id
      item.step = 0
    } else {
      item.messageId = `line:${row.id}`
      item.roomSeq = row.id
    }
    return item
  })
  return {
    items,
    cursor: next,
    partIndex: wantPart,
    part: wantPart,
    btw: [],
    startedAt: rows.length > 0 ? ms(rows[0].createdAt) : null,
  }
}

/**
 * `group-rows`: the same rows as the relay replies the window draws for a
 * closed round. `from`/`to` are message ids here, and `anchor` is ignored:
 * fx-bot keeps no ledger anchor. Rows in the range with no text yet (a lone
 * user row) draw nothing, so they are left out.
 */
export function groupRowsPage(data, groupName, { from, to } = {}) {
  const group = data.getGroup(groupName)
  if (!group) throw fail('bot/not-found', `no such group "${groupName}"`)
  const rows = data.messageRange(groupName, { from, to: to ?? null })
  const replyOf = (row) => {
    const reply = {
      botId: botIdOf(row.author),
      name: row.author,
      color: colorFor(row.author),
      text: row.text,
      roomSeq: row.id,
      time: ms(row.createdAt),
    }
    return reply
  }
  const out = []
  for (const row of rows) {
    if (row.author.startsWith('you:')) continue
    out.push(replyOf(row))
  }
  return { rows: out, open: false, speaking: [] }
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
            content: [{ type: 'text', text: block.call.result ?? (block.call.ok ? 'ok' : 'failed') }],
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

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

/** A safe file name for an upload: base name only, control chars dropped. */
function safeUploadName(name, fallback) {
  const base = basename(String(name ?? '').replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return base === '' || base === '.' || base === '..' ? fallback : base.slice(0, 120)
}

function activityRows(data, group, bot, limit) {
  const messages = data.messageRows(group, { limit: 200 }).filter((row) => row.author === bot)
  const calls = data.toolCallsForBot(group, bot, 200)
  const out = []
  for (const call of calls) {
    let text = ''
    try {
      const args = JSON.parse(call.args)
      text = typeof args?.path === 'string' ? args.path : ''
    } catch { text = '' }
    out.push({ time: ms(call.createdAt), row: { seq: out.length, kind: 'tool', name: call.name, status: call.ok ? 'done' : 'failed', step: null, text } })
  }
  for (const row of messages) {
    out.push({ time: ms(row.createdAt), row: { seq: out.length, kind: 'text', name: null, status: null, step: null, text: row.text } })
  }
  out.sort((a, b) => a.time - b.time)
  return out.slice(-limit).map((entry, index) => ({ ...entry.row, seq: index }))
}

function sessionTurns(data, bot, { beforeSeq = null, maxMessages = SESSION_PAGE } = {}) {
  const group = dmGroupName(bot)
  const limit = Math.min(Math.max(Math.trunc(Number(maxMessages)) || SESSION_PAGE, 1), 100)
  const count = data.countTurnsBefore(group, Number.MAX_SAFE_INTEGER)
  const rows = uniqueUserRows(data.messageRows(group, { before: beforeSeq, limit }))
  if (rows.length === 0) return { records: [], hasMore: false, turns: 0 }
  const byTurn = new Map()
  for (const row of rows) {
    const key = row.turnId ?? `id:${row.id}`
    if (!byTurn.has(key)) byTurn.set(key, [])
    byTurn.get(key).push(row)
  }
  const events = []
  let seq = 0
  const turnKeys = [...byTurn.keys()]
  for (let ti = 0; ti < turnKeys.length; ti += 1) {
    const key = turnKeys[ti]
    const turnRows = byTurn.get(key)
    const turnNo = count - turnKeys.length + ti + 1
    const first = turnRows[0]
    const eventsForTurn = []
    eventsForTurn.push({ seq: 0, type: 'turn/start', time: ms(first.createdAt), data: { turn: turnNo } })
    for (const row of turnRows) {
      if (!row.author.startsWith('you:')) continue
      eventsForTurn.push({ seq: 0, type: 'user/message', time: ms(row.createdAt), data: { turn: turnNo, source: { kind: 'user' }, content: [{ type: 'text', text: row.text }] } })
    }
    const calls = key.startsWith('id:') ? [] : data.toolCallsForTurn(group, key)
    const callBlocks = calls.map((call, index) => {
      let args
      try { args = JSON.parse(call.args) } catch { args = call.args }
      return { id: `call-${key}-${index}`, type: 'tool-call', name: call.name, arguments: args, call }
    })
    eventsForTurn.push({ seq: 0, type: 'step/start', time: ms(turnRows.at(-1).createdAt), data: { turn: turnNo, step: 0 } })
    for (const row of turnRows) {
      if (row.author.startsWith('you:')) continue
      const content = [...callBlocks.map((b) => ({ id: b.id, type: b.type, name: b.name, arguments: b.arguments })), { type: 'text', text: row.text }]
      eventsForTurn.push({ seq: 0, type: 'assistant/message', time: ms(row.createdAt), data: { turn: turnNo, step: 0, message: { content } } })
    }
    for (const block of callBlocks) {
      eventsForTurn.push({ seq: 0, type: 'tool/result', time: ms(block.call.createdAt), data: { turn: turnNo, step: 0, message: { source: { callId: block.id }, content: [{ type: 'text', text: block.call.result ?? (block.call.ok ? 'ok' : 'failed') }], isError: block.call.ok !== true } } })
    }
    eventsForTurn.push({ seq: 0, type: 'step/end', time: ms(turnRows.at(-1).createdAt), data: { turn: turnNo, step: 0 } })
    eventsForTurn.push({ seq: 0, type: 'turn/end', time: ms(turnRows.at(-1).createdAt), data: { turn: turnNo, reason: { kind: 'completed' } } })
    for (const ev of eventsForTurn) { ev.seq = seq; seq += 1; events.push(ev) }
  }
  const oldestId = rows[0].id
  const probe = data.messageRows(group, { before: oldestId, limit: 1 })
  return { records: events.map((event) => ({ event })), hasMore: probe.length > 0, turns: count }
}

/**
 * The window-facing service. `run` is the same async reply generator the plain
 * page uses; `change` wakes anything that reads the roster revision.
 */
export function createCompat({ data, run, onRevision = () => {}, approvals = null, workspaceDir = null, settings = null }) {
  let revision = 1
  let idle = Promise.resolve()
  const listeners = new Set()
  const feedListeners = new Set()
  const turnListeners = new Set()
  // Turn progress per group id (`dm-<bot>` for an own chat), in run order.
  // `bots` keeps every target until it answers; the first entry is the one
  // whose turn it is. A failed bot stays one beat as phase 'error'. A
  // stopped bot stays as phase 'stopped'.
  const turns = new Map()
  // One abort controller per (group, bot) with a turn running, so a stop
  // call can end the model call for just that bot. `stoppedBots` remembers
  // the names a stop gave during a group turn; the engine reads it before
  // each bot starts, so a bot that has not run yet is skipped, not run.
  const turnControllers = new Map()
  const stoppedBots = new Set()

  const botTurnKey = (group, bot) => `${group}:${bot}`

  const bump = () => {
    revision += 1
    onRevision(revision)
  }

  const bumpRoster = () => {
    bump()
    emitFeed('roster', {})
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
    if (phase !== 'stopped' && phase !== 'error') touchRunningTurn(group, [bot], turnId)
    if (phase === 'tool') {
      entry.phase = 'tool'
      entry.tool = typeof status.tool === 'string' && status.tool !== '' ? status.tool : null
    } else if (phase === 'stopped') {
      entry.phase = 'stopped'
      entry.tool = null
      current.phase = 'stopped'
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
    if (/already exists/.test(message) || /already named/.test(message)) return fail('bot/refused', message)
    return fail('bot/invalid', message)
  }

  function botNameOf(value) {
    return plainNameOf(value)
  }

  const botNameFrom = (value) => plainNameOf(value)
  const roomNameFrom = (value) => {
    if (typeof value !== 'string') return ''
    const text = value.trim()
    const key = parseSessionKey(text)
    if (key !== null) return key.kind === 'dm' ? dmGroupName(key.name) : key.name
    return text.startsWith('room:') ? text.slice(5) : text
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
    const id = botNameFrom(body.id)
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
    let step = 0
    while (data.getBot(candidate) || candidate.startsWith('dm-') || data.getGroup(candidate)) {
      step += 1
      // Prefer a readable name first: `temp-group`, then `temp-group-2`.
      const suffix = step === 1 ? '-group' : `-group-${step}`
      candidate = `${stem.slice(0, Math.max(0, 32 - suffix.length))}${suffix}`
    }
    return candidate
  }

  function createRoom(body) {
    const members = Array.isArray(body.members) ? body.members.map(botNameFrom).filter(Boolean) : []
    const admin = botNameFrom(body.admin) || members[0] || ''
    if (admin === '') throw fail('bot/invalid', 'a group needs an admin bot')
    const typed = botNameOf(body.name)
    // A name the user typed must be free; only a derived one is made unique.
    // The store refuses a typed name that a bot already has; this pre-check
    // keeps one clear sentence for a typed group name.
    if (typed !== '' && data.getBot(typed)) {
      throw fail('bot/refused', `cannot create group "${typed}": a bot is already named ${typed}`)
    }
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
    const id = roomNameFrom(body.id)
    if (id === '') throw fail('bot/invalid', 'room id must not be empty')
    const changes = {}
    if (typeof body.name === 'string') {
      if (body.name.trim() === '') throw fail('bot/invalid', 'group name must not be empty')
      changes.name = body.name.trim()
    }
    if (body.admin !== undefined) changes.adminBot = botNameFrom(body.admin)
    if (body.adminBot !== undefined) changes.adminBot = botNameFrom(body.adminBot)
    if (Array.isArray(body.add)) changes.add = body.add.map(botNameFrom).filter(Boolean)
    if (Array.isArray(body.remove)) changes.remove = body.remove.map(botNameFrom).filter(Boolean)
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

  // The running-turn facts the shared delete guards read. Live turns are
  // rows in the store (see `recordRunningTurn` below), so this reads them
  // and every process sees the same turns. The in-process turn map is a
  // fallback for a store without those rows, and keeps a turn visible in
  // the first instant before its row is written.
  const runningGroups = () => {
    const groups = new Set(
      typeof data.runningTurns === 'function' ? data.runningTurns().map((row) => row.group) : [],
    )
    for (const [group, turn] of turns) {
      if (turn.phase !== 'done' && turn.phase !== 'error' && turn.phase !== 'stopped') groups.add(group)
    }
    return groups
  }

  const hasRunningTurn = (group) => runningGroups().has(group)

  // Record this turn in the store, one row per bot, so the REPL delete
  // plans refuse it too. The rows are touched on every progress note and
  // on a timer while the turn runs (so a long, quiet turn is never stale),
  // and removed when the turn ends, fails or is stopped. A store without
  // the running-turn rows (an old test stub) simply keeps no record.
  const canRecordTurns = typeof data.startRunningTurn === 'function'
  const recordRunningTurn = (group, bots, turnId) => {
    if (!canRecordTurns) return
    for (const bot of bots) {
      try { data.startRunningTurn({ group, bot, turnId }) } catch { /* a closed store */ }
    }
  }
  const touchRunningTurn = (group, bots, turnId) => {
    if (!canRecordTurns || typeof data.touchRunningTurn !== 'function') return
    for (const bot of bots) {
      try { data.touchRunningTurn({ group, bot, turnId }) } catch { /* a closed store */ }
    }
  }
  const forgetRunningTurn = (group, bots, turnId) => {
    if (!canRecordTurns || typeof data.endRunningTurn !== 'function') return
    for (const bot of bots) {
      try { data.endRunningTurn({ group, bot, turnId }) } catch { /* a closed store */ }
    }
  }

  function stopBotIn(group, bot) {
    stoppedBots.add(botTurnKey(group, bot))
    const controller = turnControllers.get(botTurnKey(group, bot))
    if (controller) {
      try { controller.abort(new Error('stopped by the user')) } catch { /* already closed */ }
    }
    // A stub `run` that reads no signal still ends when the turn record says
    // stopped: mark the entry now, so the status line clears at once.
    const current = turns.get(group)
    if (current) {
      const entry = current.bots.find((item) => item.botId === bot)
      if (entry && entry.phase !== 'stopped') {
        entry.phase = 'stopped'
        entry.tool = null
        current.phase = 'stopped'
        noteProgress()
      }
    }
    // The store row goes now, so a delete from either front end is free
    // as soon as the turn is stopped, not only when the run unwinds.
    const stopping = turns.get(group)
    if (stopping) forgetRunningTurn(group, [bot], stopping.turnId)
    // A pending approval would hold the turn open after the abort. Denying
    // it through the approvals service ends the wait the same way close
    // does, and the row stays decided rather than waiting forever.
    if (approvals) {
      for (const row of data.pendingApprovals()) {
        if (row.group === group && row.bot === bot) approvals.answer(row.id, false)
      }
    }
  }

  function stopEveryBot(group) {
    const current = turns.get(group)
    const names = current ? current.bots.map((entry) => entry.botId) : []
    for (const bot of names) stopBotIn(group, bot)
    return names.length
  }

  function deleteBot(body) {
    const id = botNameFrom(body.id)
    if (id === '') throw fail('bot/invalid', 'bot id must not be empty')
    const bot = data.getBot(id)
    if (!bot) throw fail('bot/not-found', `no such bot "${id}"`)
    const refused = botDeleteRefusal(data, id)
    if (refused) throw fail('bot/refused', refused)
    if (bot.main === true) {
      const others = data.listBots().filter((row) => row.name !== id)
      if (others.length > 0) data.setBotMain(others[0].name, true)
    }
    try { data.deleteBot(id) } catch (error) { throw storeError(error) }
    turns.delete(dmGroupName(id))
    bump()
    emitFeed('roster', {})
    return true
  }

  function duplicateBot(body) {
    const id = botNameFrom(body.id)
    if (id === '') throw fail('bot/invalid', 'bot id must not be empty')
    if (!data.getBot(id)) throw fail('bot/not-found', `no such bot "${id}"`)
    let copy
    try { copy = data.duplicateBot(id) } catch (error) { throw storeError(error) }
    bump()
    emitFeed('roster', {})
    return botEntry(data, copy)
  }

  function setMain(body) {
    const id = botNameFrom(body.id)
    if (id === '') throw fail('bot/invalid', 'bot id must not be empty')
    if (!data.getBot(id)) throw fail('bot/not-found', `no such bot "${id}"`)
    if (body.main === false) {
      try { data.setBotMain(id, false) } catch (error) { throw storeError(error) }
    } else {
      try { data.setBotMain(id, true) } catch (error) { throw storeError(error) }
    }
    bump()
    emitFeed('roster', {})
    return true
  }

  function deleteRoom(body) {
    const id = roomNameFrom(body.id)
    if (id === '') throw fail('bot/invalid', 'room id must not be empty')
    const group = data.getGroup(id)
    if (!group) throw fail('bot/not-found', `no such group "${id}"`)
    // A `dm-` group is one bot's own chat, never a room the user made, so the
    // last-group rule does not protect it. The shared guard in
    // src/delete-guards.js carries the detail.
    const lastGroup = lastGroupRefusal(data, id)
    if (lastGroup) throw fail('bot/refused', lastGroup)
    const running = groupDeleteRefusal(data, id)
    if (running) throw fail('bot/refused', running)
    try { data.deleteGroup(id) } catch (error) { throw storeError(error) }
    turns.delete(id)
    bump()
    emitFeed('roster', {})
    return true
  }

  function stopChat(body) {
    const botId = botNameFrom(body.botId ?? body.id)
    if (botId === '') throw fail('bot/invalid', 'bot id must not be empty')
    const bot = data.getBot(botId)
    if (!bot) throw fail('bot/not-found', `no such bot "${botId}"`)
    let stopped = 0
    for (const group of data.groupsForBot(botId)) {
      if (hasRunningTurn(group)) { stopBotIn(group, botId); stopped += 1 }
    }
    if (stopped === 0) {
      const own = dmGroupName(botId)
      if (hasRunningTurn(own)) { stopBotIn(own, botId); stopped += 1 }
    }
    bump()
    emitFeed('roster', {})
    return true
  }

  function stopMemberWork(body) {
    const roomId = roomNameFrom(body.roomId ?? body.room ?? body.group)
    const botId = botNameFrom(body.botId ?? body.bot ?? body.id)
    if (roomId === '' || botId === '') throw fail('bot/invalid', 'room id and bot id must be given')
    if (!data.getGroup(roomId)) throw fail('bot/not-found', `no such group "${roomId}"`)
    if (!data.isMember(roomId, botId)) throw fail('bot/not-found', `"${botId}" is not a member of "${roomId}"`)
    if (hasRunningTurn(roomId)) stopBotIn(roomId, botId)
    bump()
    emitFeed('roster', {})
    return true
  }

  function stopRoomWork(body) {
    const roomId = roomNameFrom(body.roomId ?? body.room ?? body.group ?? body.id)
    if (roomId === '') throw fail('bot/invalid', 'room id must not be empty')
    if (!data.getGroup(roomId)) throw fail('bot/not-found', `no such group "${roomId}"`)
    if (hasRunningTurn(roomId)) stopEveryBot(roomId)
    bump()
    emitFeed('roster', {})
    return true
  }

  function changesCheck(body) {
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    if (!Number.isInteger(body.seq)) return false
    const key = parseSessionKey(sessionId)
    if (key === null) return false
    const group = key.kind === 'dm' ? dmGroupName(key.name) : key.name
    if (!data.getGroup(group)) return false
    // fx-bot keeps no per-turn file snapshot, so there is no diff to prove
    // against `seq`. What it does have is the workspace folder every bot
    // writes to, plus the recorded tool calls. Answer true when that turn's
    // rows still exist and the workspace holds files the turn touched.
    const rows = data.toolCallsSince(group, null)
    if (rows.length === 0) return false
    const root = workspaceDir
    if (typeof root !== 'string' || root === '') return false
    const touched = new Set()
    for (const row of rows) {
      try {
        const args = JSON.parse(row.args)
        const path = args?.path ?? args?.file ?? args?.name
        if (typeof path === 'string' && path !== '') touched.add(path)
      } catch { /* a cut argument is not the whole path; the name still counts below */ }
    }
    if (touched.size === 0) return false
    for (const path of touched) {
      try {
        if (statSync(join(root, path)).isFile()) return true
      } catch { /* the file may have been removed; keep looking */ }
    }
    return false
  }

  function fileText(body) {
    const file = typeof body.file === 'string' ? body.file : ''
    if (file.trim() === '') throw fail('bot/invalid', 'file path must not be empty')
    if (typeof workspaceDir !== 'string' || workspaceDir === '') {
      throw fail('bot/refused', 'no workspace is set')
    }
    let full
    try {
      full = resolveInside(workspaceDir, file)
    } catch {
      throw fail('bot/refused', 'Path is outside the active workspace')
    }
    let info
    try {
      info = statSync(full)
    } catch {
      return undefined
    }
    if (!info.isFile()) return undefined
    if (info.size > MAX_FILE_BYTES) {
      throw fail('bot/refused', `file is over ${MAX_FILE_BYTES} bytes`)
    }
    const text = readFileSync(full, 'utf8')
    return { whole: true, text, length: text.length, file }
  }

  const IMAGE_MIME = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml', '.avif': 'image/avif',
  }
  const MAX_WORKSPACE_LIST = 1000

  function workspaceRoot() {
    if (typeof workspaceDir !== 'string' || workspaceDir === '') throw fail('bot/refused', 'no workspace is set')
    return workspaceDir
  }

  function workspaceList(body) {
    const root = workspaceRoot()
    const rawPath = typeof body.path === 'string' ? body.path : ''
    const includeHidden = body.includeHidden === true
    let dirFull
    try {
      dirFull = rawPath === '' ? root : resolveInside(root, rawPath, { allowRoot: true })
    } catch {
      throw fail('bot/refused', 'Path is outside the active workspace')
    }
    let info
    try { info = statSync(dirFull) } catch { throw fail('bot/not-found', `no such folder "${rawPath}"`) }
    if (!info.isDirectory()) throw fail('bot/invalid', `path "${rawPath}" is not a folder`)
    let names
    try { names = readdirSync(dirFull) } catch (error) { throw fail('bot/refused', error?.message ?? String(error)) }
    const relDir = rawPath === '' ? '' : rawPath.split(/[\\/]+/).join('/')
    const entries = []
    for (const name of names) {
      if (!includeHidden && name.startsWith('.')) continue
      const rel = relDir === '' ? name : `${relDir}/${name}`
      let kind = 'file'
      let size
      let mtimeMs
      try {
        const st = statSync(join(dirFull, name))
        kind = st.isDirectory() ? 'dir' : 'file'
        size = st.size
        mtimeMs = st.mtimeMs
      } catch { continue }
      entries.push({ path: rel, name, kind, size, mtimeMs })
    }
    entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1))
    const total = entries.length
    const offset = Number.isInteger(body.offset) && body.offset > 0 ? body.offset : 0
    const limit = Number.isInteger(body.limit) && body.limit > 0 ? Math.min(body.limit, MAX_WORKSPACE_LIST) : MAX_WORKSPACE_LIST
    const page = entries.slice(offset, offset + limit)
    return {
      root,
      rootName: basename(root),
      roots: [{ path: root, name: basename(root), primary: true }],
      path: relDir,
      entries: page,
      total,
      truncated: offset + page.length < total,
      missing: false,
    }
  }

  function workspaceRead(body) {
    const root = workspaceRoot()
    const rawPath = typeof body.path === 'string' ? body.path : ''
    if (rawPath.trim() === '') throw fail('bot/invalid', 'file path must not be empty')
    let full
    try {
      full = resolveInside(root, rawPath)
    } catch (error) {
      // The panel keys its outside-workspace state off this exact sentence.
      throw fail('bot/refused', 'Path is outside the active workspace')
    }
    let info
    try { info = statSync(full) } catch { throw fail('bot/not-found', `no such file "${rawPath}"`) }
    const rel = relative(root, full).split(sep).join('/')
    const name = basename(full)
    if (info.isDirectory()) return { kind: 'dir', path: rel, root, name }
    if (!info.isFile()) throw fail('bot/refused', `path "${rawPath}" is not a file`)
    const ext = extname(name).toLowerCase()
    const mime = IMAGE_MIME[ext]
    if (mime) {
      if (ext === '.svg') {
        if (info.size > MAX_FILE_BYTES) return { kind: 'too-large', maxBytes: MAX_FILE_BYTES, path: rel, name, size: info.size, mtimeMs: info.mtimeMs, root }
        const text = readFileSync(full, 'utf8')
        return { kind: 'svg', mime, text, base64: readFileSync(full).toString('base64'), path: rel, name, size: info.size, mtimeMs: info.mtimeMs, root, ext }
      }
      if (info.size > MAX_FILE_BYTES) return { kind: 'too-large', maxBytes: MAX_FILE_BYTES, path: rel, name, size: info.size, mtimeMs: info.mtimeMs, root }
      return { kind: 'image', mime, base64: readFileSync(full).toString('base64'), path: rel, name, size: info.size, mtimeMs: info.mtimeMs, root, ext }
    }
    if (info.size > MAX_FILE_BYTES) return { kind: 'too-large', maxBytes: MAX_FILE_BYTES, path: rel, name, size: info.size, mtimeMs: info.mtimeMs, root }
    // Text up to 256 KiB, chunked by byte offset so a long file loads in parts.
    const offset = Number.isInteger(body.offset) && body.offset > 0 ? body.offset : 0
    const byteLimit = Number.isInteger(body.byteLimit) && body.byteLimit > 0 ? Math.min(body.byteLimit, MAX_FILE_BYTES) : MAX_FILE_BYTES
    const bytes = readFileSync(full)
    const end = Math.min(bytes.length, offset + byteLimit, MAX_FILE_BYTES)
    const text = bytes.subarray(offset, end).toString('utf8')
    const hasMore = end < bytes.length && end < MAX_FILE_BYTES
    return {
      kind: 'text', text, path: rel, name, size: info.size, totalBytes: info.size,
      offset, nextOffset: end, hasMore, truncated: hasMore || bytes.length > MAX_FILE_BYTES,
      mtimeMs: info.mtimeMs, root,
    }
  }

  function roomProgress(body) {
    const sessionId = typeof body.roomId === 'string' ? body.roomId : ''
    if (sessionId === '') return []
    const key = parseSessionKey(sessionId)
    let group = null
    if (key !== null) group = key.kind === 'dm' ? dmGroupName(key.name) : key.name
    else if (data.getGroup(sessionId)) group = sessionId
    else if (data.getBot(sessionId)) group = dmGroupName(sessionId)
    if (group === null || !data.getGroup(group)) return []
    const current = turns.get(group)
    if (!current) return []
    const currentEntry = current.bots[0] ?? null
    const speaking = currentEntry && (currentEntry.phase === 'thinking' || currentEntry.phase === 'tool')
      ? [currentEntry.botId]
      : []
    const entry = {
      callId: current.turnId,
      replies: [],
      speaking,
      current: currentEntry?.botId ?? null,
      next: current.next.slice(),
      phase: current.phase,
    }
    return [entry]
  }

  function taskNote(body) {
    const roomId = roomNameFrom(body.roomId)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (roomId === '' || id === '' || text === '') throw fail('bot/invalid', 'room id, task id and text must be given')
    if (!data.getGroup(roomId)) throw fail('bot/not-found', `no such group "${roomId}"`)
    try {
      data.addGroupTask({ group: roomId, taskId: id, text })
    } catch (error) { throw storeError(error) }
    bump()
    emitFeed('roster', {})
    return true
  }

  function taskCancel(body) {
    const roomId = roomNameFrom(body.roomId)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (roomId === '' || id === '') throw fail('bot/invalid', 'room id and task id must be given')
    if (!data.getGroup(roomId)) throw fail('bot/not-found', `no such group "${roomId}"`)
    data.cancelGroupTask(roomId, id)
    bump()
    emitFeed('roster', {})
    return true
  }

  function usageView(body) {
    const records = data.usageRecords({ limit: 100000 })
    const counts = data.usageCounts()
    const hourKey = (at) => new Date(at).toISOString().slice(0, 13).replace('T', ' ')
    const now = Date.now()
    const owners = []
    const ownerIdx = new Map()
    const models = []
    const modelIdx = new Map()
    const rows = []
    const bucket = new Map()
    const ensureOwner = (key, entry) => { if (!ownerIdx.has(key)) { ownerIdx.set(key, owners.length); owners.push(entry) } return ownerIdx.get(key) }
    const ensureModel = (m) => { const name = m && m !== '' ? m : 'unknown'; if (!modelIdx.has(name)) { modelIdx.set(name, models.length); models.push({ key: name, name, model: name, id: name }) } return modelIdx.get(name) }
    for (const rec of records) {
      const isDm = rec.group && rec.group.startsWith('dm-')
      const ownerKey = rec.group && !isDm ? `room:${rec.group}` : `bot:${rec.bot}`
      const ownerEntry = rec.group && !isDm
        ? { key: ownerKey, id: roomIdOf(rec.group), name: rec.group, kind: 'room' }
        : { key: ownerKey, id: botIdOf(rec.bot), name: rec.bot, kind: 'bot' }
      const oi = ensureOwner(ownerKey, ownerEntry)
      const mi = ensureModel(rec.model)
      const kind = rec.group && !isDm ? 'group' : 'chat'
      const hr = hourKey(rec.createdAt ? Date.parse(rec.createdAt) : now)
      const k = [hr, oi, mi, kind].join('\u0000')
      let row = bucket.get(k)
      if (!row) { row = [hr, oi, mi, kind, 0, 0, 0, 0, 0]; bucket.set(k, row); rows.push(row) }
      row[4] += rec.inputTokens ?? 0
      row[5] += rec.cacheReadTokens ?? 0
      row[6] += rec.cacheWriteTokens ?? 0
      row[7] += rec.outputTokens ?? 0
      row[8] += 1
    }
    // Ensure every bot / room appears even without records, so owners list is stable.
    for (const bot of data.listBots()) ensureOwner(`bot:${bot.name}`, { key: `bot:${bot.name}`, id: botIdOf(bot.name), name: bot.name, kind: 'bot' })
    for (const group of data.listGroups().filter((g) => !g.name.startsWith('dm-'))) ensureOwner(`room:${group.name}`, { key: `room:${group.name}`, id: roomIdOf(group.name), name: group.name, kind: 'room' })
    if (models.length === 0) ensureModel('unknown')
    rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    return {
      now: hourKey(now),
      rows,
      owners,
      models,
      kinds: ['chat', 'group'],
      scanning: false,
      counts,
      hasRecords: records.length > 0,
      note: records.length > 0 ? null : 'libfx keeps no usage records in fx-bot yet. Token numbers appear here after a model turn reports input, output, cache read and cache write tokens.',
    }
  }

  function runStats(body) {
    const botId = botNameFrom(body.botId ?? body.bot ?? body.id)
    if (botId === '') throw fail('bot/invalid', 'bot id must not be empty')
    const bot = data.getBot(botId)
    if (!bot) throw fail('bot/not-found', `no such bot "${botId}"`)
    const mine = data.usageCounts().bots[botId] ?? { messages: 0, turns: 0, toolCalls: 0, approvals: 0 }
    const recs = data.usageRecords({ limit: 100000 }).filter((r) => r.bot === botId)
    const sum = (f) => recs.reduce((a, r) => a + (r[f] ?? 0), 0)
    const cacheRead = sum('cacheReadTokens')
    const cacheWrite = sum('cacheWriteTokens')
    const input = sum('inputTokens')
    const output = sum('outputTokens')
    const has = recs.some((r) => r.inputTokens !== null || r.outputTokens !== null || r.cacheReadTokens !== null || r.cacheWriteTokens !== null)
    return {
      sessionStats: { turns: mine.turns },
      tokenUsage: has ? { uncachedInputTokens: Math.max(0, input - cacheRead - cacheWrite), inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output } : null,
      contextPressure: null,
      counts: mine,
    }
  }

  function scheduleTiming(task) {
    const when = task?.when ?? {}
    const kind = typeof when.kind === 'string' && when.kind !== '' ? when.kind : ''
    let timing
    if (kind === 'at' && typeof when.at === 'string') timing = when.at
    else if (kind === 'every' && Number.isFinite(Number(when.minutes))) timing = `${when.minutes}m`
    else if ((kind === 'daily' || kind === 'weekly') && typeof when.time === 'string') timing = when.time
    else throw fail('bot/invalid', 'a schedule needs a time')
    return { kind, timing, raw: when }
  }

  function scheduleView() {
    const tasks = data.listSchedules().map((row) => {
      let scheduledAt = null
      if (row.kind === 'at') {
        const parsed = Date.parse(row.timing)
        scheduledAt = Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
      }
      const task = {
        id: String(row.id),
        sessionId: row.bot ? sessionKey('dm', row.bot) : sessionKey('room', row.group),
        botId: row.bot ? botIdOf(row.bot) : undefined,
        roomId: row.group ? roomIdOf(row.group) : undefined,
        title: row.title,
        prompt: row.prompt ?? undefined,
        script: row.script ?? undefined,
        mode: row.mode,
        kind: row.kind,
        status: row.enabled ? 'active' : 'paused',
        timeZone: undefined,
        scheduledAt,
        everySeconds: row.kind === 'every' ? Number(String(row.timing).replace(/m$/, '')) * 60 : undefined,
        time: row.kind === 'daily' || row.kind === 'weekly' ? row.timing : undefined,
        weekdays: undefined,
        expression: undefined,
      }
      return task
    })
    return {
      tasks,
      available: false,
      scriptAvailable: false,
      pending: false,
      canEnable: false,
      canPause: true,
      restartRequired: false,
      reason: 'disabled',
    }
  }

  function scheduleCreate(body) {
    const target = plainNameOf(typeof body.target === 'string' ? body.target.trim() : '')
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    if (target === '' || title === '') throw fail('bot/invalid', 'a schedule needs a target and a title')
    const { kind, timing } = scheduleTiming(body)
    const mode = body.mode === 'script' ? 'script' : 'prompt'
    let bot = null
    let group = null
    if (data.getBot(target)) bot = target
    else if (data.getGroup(target)) group = target
    else throw fail('bot/not-found', `no such bot or group "${target}"`)
    let row
    try {
      row = data.createSchedule({
        bot,
        group,
        title,
        prompt: typeof body.prompt === 'string' ? body.prompt : null,
        script: typeof body.script === 'string' ? body.script : null,
        mode,
        kind,
        timing,
      })
    } catch (error) { throw storeError(error) }
    bump()
    emitFeed('roster', {})
    return scheduleView()
  }

  function scheduleDelete(body) {
    const id = Number(body.id)
    if (!Number.isInteger(id) || id < 1) throw fail('bot/invalid', 'schedule id must be given')
    if (!data.getSchedule(id)) throw fail('bot/not-found', `no such schedule "${id}"`)
    data.deleteSchedule(id)
    bump()
    emitFeed('roster', {})
    return scheduleView()
  }

  function schedulePause(body) {
    const id = Number(body.id)
    if (!Number.isInteger(id) || id < 1) throw fail('bot/invalid', 'schedule id must be given')
    if (!data.getSchedule(id)) throw fail('bot/not-found', `no such schedule "${id}"`)
    const active = body.active === true
    data.setScheduleEnabled(id, active)
    bump()
    emitFeed('roster', {})
    return scheduleView()
  }

  function scheduleRun(body) {
    const id = Number(body.id)
    if (!Number.isInteger(id) || id < 1) throw fail('bot/invalid', 'schedule id must be given')
    const row = data.getSchedule(id)
    if (!row) throw fail('bot/not-found', `no such schedule "${id}"`)
    return {
      view: scheduleView(),
      result: { outcome: 'error', error: 'scheduled tasks do not run yet', durationMs: 0 },
    }
  }

  function scheduleEnable() {
    return scheduleView()
  }

  function memorySubject(body) {
    const roomId = roomNameFrom(body.roomId)
    const botId = botNameFrom(body.botId)
    if (roomId !== '' && body.botId === undefined) {
      if (!data.getGroup(roomId)) throw fail('bot/not-found', `no such group "${roomId}"`)
      return { group: roomId, bot: null }
    }
    if (botId === '') throw fail('bot/invalid', 'bot id or room id must be given')
    if (!data.getBot(botId)) throw fail('bot/not-found', `no such bot "${botId}"`)
    return { bot: botId, group: null }
  }

  function memoryEntryOf(note) {
    const scope = note.group ? 'team' : 'own'
    return {
      scope,
      topic: null,
      text: note.text,
      added: note.createdAt ? new Date(note.createdAt).toISOString().slice(0, 10) : '',
      by: null,
      source: null,
      until: null,
      expired: false,
      pinned: note.pinned === true,
      id: note.id,
      group: note.group,
      bot: note.bot,
      createdAt: note.createdAt,
      tags: note.tags,
    }
  }

  function memoryView(body) {
    const subject = memorySubject(body)
    let notes
    let scopes
    if (subject.group) {
      // A group view reads only the group memory store: notes saved with this
      // group (group_name = group). A bot's private notes (group null) must
      // never appear here, even when that bot is a member of the group. Walk
      // every bot so notes saved by a bot that later left the group are still
      // found, and dedup by id.
      const seen = new Set()
      const all = []
      for (const bot of data.listBots()) {
        for (const note of data.memoryNotes({ bot: bot.name, group: subject.group })) {
          if (note.group !== subject.group) continue
          if (seen.has(note.id)) continue
          seen.add(note.id)
          all.push(note)
        }
      }
      notes = all.sort((a, b) => b.id - a.id)
      scopes = ['group']
    } else {
      notes = data.memoryNotes({ bot: subject.bot })
      scopes = ['own', 'team']
    }
    const entries = notes.map((note) => {
      const entry = memoryEntryOf(note)
      // In a group view, shared notes belong to the group scope, not the team
      // scope used by a bot's own panel.
      if (subject.group && note.group) entry.scope = 'group'
      return entry
    })
      .sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || b.id - a.id)
    const sizes = { own: 0, team: 0, group: 0 }
    for (const entry of entries) sizes[entry.scope] = (sizes[entry.scope] ?? 0) + entry.text.length
    const limits = { own: 4096, team: 4096, group: 4096 }
    const keys = { own: subject.bot ?? (subject.group ? `room:${subject.group}` : ''), team: 'team', group: subject.group ?? '' }
    const summaryText = entries.length === 0 ? null
      : entries.slice(0, 20).map((entry) => entry.pinned ? `**Pinned:** ${entry.text}` : entry.text).join('\n\n')
    return {
      entries,
      summary: summaryText === null ? null : { text: summaryText, at: Math.max(...entries.map((entry) => ms(entry.createdAt))) },
      fresh: entries.length > 0,
      summarizing: false,
      error: null,
      sizes,
      limits,
      keys,
      places: [],
      tidy: null,
      ownerKey: subject.group ? `room:${subject.group}` : `bot:${subject.bot}`,
    }
  }

  function stripQuotes(value) {
    const trimmed = String(value ?? '').trim()
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      return trimmed.slice(1, -1).trim()
    }
    return trimmed
  }

  function findMemoryEntry(entries, phrase) {
    const needle = stripQuotes(phrase).toLowerCase()
    if (needle === '') return null
    let found = entries.find((entry) => String(entry.text ?? '').toLowerCase() === needle)
    if (found) return found
    found = entries.find((entry) => String(entry.text ?? '').toLowerCase().includes(needle))
    return found ?? null
  }

  function memoryAsk(body) {
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (text === '') throw fail('bot/invalid', 'question must not be empty')
    const subject = memorySubject(body)
    const view = memoryView(body)

    // "Ask or update" is one box. When the text is a change command, apply it
    // instead of only searching: change/update/replace/edit, remove/delete/forget,
    // or add/remember/save. Otherwise fall back to the text search below.
    const editMatch = text.match(/^(?:change|update|replace|edit)\s+(.+?)\s+(?:to|with|->|=>)\s+(.+)$/i)
    const removeMatch = text.match(/^(?:remove|delete|forget)\s+(.+)$/i)
    const addMatch = text.match(/^(?:add|remember|save)\s+(.+)$/i)

    const changes = []
    const isGroupSubject = subject.group !== null && subject.group !== undefined
    const botForAdd = isGroupSubject
      ? (data.listMembers(subject.group)[0]?.bot ?? '')
      : subject.bot

    if (editMatch) {
      const oldPhrase = stripQuotes(editMatch[1])
      const newPhrase = stripQuotes(editMatch[2])
      if (newPhrase === '') {
        changes.push({ op: 'edit', scope: 'own', text: '', ok: false, error: 'the new note is empty' })
      } else {
        const target = findMemoryEntry(view.entries, oldPhrase)
        if (!target) {
          changes.push({ op: 'edit', scope: 'own', text: newPhrase, ok: false, error: 'no matching note' })
        } else {
          const group = target.group ?? null
          const scope = target.scope
          try {
            data.deleteMemory(target.id)
            data.addMemory({ bot: isGroupSubject ? botForAdd : subject.bot, group, text: newPhrase })
            bumpRoster()
            changes.push({ op: 'edit', scope, text: newPhrase, ok: true })
          } catch (failure) {
            changes.push({ op: 'edit', scope, text: newPhrase, ok: false, error: failure?.message ?? String(failure) })
          }
        }
      }
      const nextView = memoryView(body)
      return { reply: '', changes, view: nextView }
    }

    if (removeMatch) {
      const phrase = stripQuotes(removeMatch[1])
      const target = findMemoryEntry(view.entries, phrase)
      if (!target) {
        changes.push({ op: 'remove', scope: 'own', text: phrase, ok: false, error: 'no matching note' })
      } else {
        try {
          data.deleteMemory(target.id)
          bumpRoster()
          changes.push({ op: 'remove', scope: target.scope, text: target.text, ok: true })
        } catch (failure) {
          changes.push({ op: 'remove', scope: target.scope, text: target.text, ok: false, error: failure?.message ?? String(failure) })
        }
      }
      const nextView = memoryView(body)
      return { reply: '', changes, view: nextView }
    }

    if (addMatch) {
      let phrase = stripQuotes(addMatch[1])
      let group = null
      let scope = isGroupSubject ? 'group' : 'own'
      const teamPrefix = phrase.match(/^team[:\s]+(.+)$/i)
      if (teamPrefix && !isGroupSubject) {
        group = data.groupsForBot(subject.bot)[0] ?? null
        scope = group ? 'team' : 'own'
        phrase = stripQuotes(teamPrefix[1])
      }
      if (phrase === '') {
        changes.push({ op: 'add', scope, text: '', ok: false, error: 'the note is empty' })
      } else {
        try {
          data.addMemory({ bot: botForAdd, group, text: phrase })
          bumpRoster()
          changes.push({ op: 'add', scope, text: phrase, ok: true })
        } catch (failure) {
          changes.push({ op: 'add', scope, text: phrase, ok: false, error: failure?.message ?? String(failure) })
        }
      }
      const nextView = memoryView(body)
      return { reply: '', changes, view: nextView }
    }

    const words = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    const scored = []
    for (const entry of view.entries) {
      const hay = `${entry.text} ${entry.tags ?? ''}`.toLowerCase()
      let score = 0
      for (const word of words) if (hay.includes(word)) score += 1
      if (score > 0) scored.push({ entry, score })
    }
    scored.sort((a, b) => b.score - a.score || b.entry.id - a.id)
    const hits = scored.slice(0, 5)
    let reply
    if (hits.length === 0) reply = 'No note matches that question.'
    else reply = hits.map((hit) => hit.entry.text).join('\n')
    return { reply, changes: [], view }
  }

  function sessionPage(body) {
    // The group-activity dialog sends { groupActivity: { roomId, botId, since,
    // switching, handle } } and polls; the session transcript sends
    // { sessionId, beforeSeq, throughSeq, maxMessages }.
    if (body.groupActivity && typeof body.groupActivity === 'object') {
      const ga = body.groupActivity
      const roomId = roomNameFrom(ga.roomId)
      const botId = botNameOf(ga.botId)
      if (roomId === '' || botId === '') throw fail('bot/invalid', 'room and bot must be given')
      const group = data.getGroup(roomId)
      if (!group) throw fail('bot/not-found', `no such group "${roomId}"`)
      if (!data.getBot(botId)) throw fail('bot/not-found', `no such bot "${botId}"`)
      const since = typeof ga.since === 'number' && Number.isFinite(ga.since) ? ga.since : null
      const rows = activityRows(data, roomId, botId, 40)
      const turn = turns.get(roomId)
      const entry = turn?.bots?.find((b) => b.botId === botId)
      let status = 'done'
      if (entry?.phase === 'thinking') status = 'running'
      else if (entry?.phase === 'stopped') status = 'stopped'
      else if (entry?.phase === 'error') status = 'failed'
      const pending = approvals ? data.pendingApprovals().filter((a) => a.group === roomId && a.bot === botId) : []
      if (pending.length > 0) status = 'approval'
      return {
        handle: ga.handle ?? null,
        status,
        startedAt: since,
        finishedAt: null,
        step: Number.isInteger(entry?.step) ? entry.step : null,
        truncated: rows.length >= 40,
        canStop: entry !== undefined,
        trigger: null,
        goal: null,
        recentError: entry?.phase === 'error' ? 'error' : null,
        approvalIds: pending.map((a) => a.id),
        rows,
      }
    }
    const key = parseSessionKey(body.sessionId)
    if (key === null) throw fail('bot/invalid', 'unknown session')
    if (key.kind !== 'dm') throw fail('bot/invalid', 'unknown session')
    if (!data.getBot(key.name)) throw fail('bot/not-found', `no such bot "${key.name}"`)
    const beforeSeq = Number.isFinite(body.beforeSeq) ? Math.trunc(body.beforeSeq) : null
    const through = Number.isFinite(body.throughSeq) ? Math.trunc(body.throughSeq) : null
    // The transcript pages by event seq. fx-bot events are built per page, so
    // seq is page-local; beforeSeq is read as a message-id cursor when it
    // names an older message, else the page holds the newest messages.
    const page = sessionTurns(data, key.name, { beforeSeq, maxMessages: body.maxMessages })
    const records = through === null ? page.records : page.records.filter((r) => r.event.seq <= through)
    return { records, hasMore: page.hasMore, turns: page.turns }
  }

  function stageUpload(body, isImage) {
    const mediaType = botNameOf(body.mediaType)
    if (isImage && !IMAGE_TYPES.has(mediaType)) {
      throw fail('bot/refused', `image type "${mediaType || 'unknown'}" is not supported`)
    }
    const dataValue = typeof body.data === 'string' ? body.data : ''
    if (dataValue === '') throw fail('bot/invalid', 'file data must not be empty')
    let bytes
    try {
      bytes = Buffer.from(dataValue, 'base64')
    } catch {
      throw fail('bot/invalid', 'file data is not base64')
    }
    if (bytes.length === 0) throw fail('bot/invalid', 'file data is empty')
    if (bytes.length > MAX_STAGE_BYTES) {
      throw fail('bot/refused', `file is too large (max ${MAX_STAGE_BYTES} bytes)`)
    }
    if (typeof workspaceDir !== 'string' || workspaceDir === '') {
      throw fail('bot/refused', 'no workspace is set')
    }
    const name = safeUploadName(body.name, isImage ? 'image' : 'file')
    const uploads = join(workspaceDir, 'uploads')
    mkdirSync(uploads, { recursive: true })
    const stem = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const dot = name.lastIndexOf('.')
    const stored = dot > 0 ? `${stem}${name.slice(dot)}` : stem
    writeFileSync(join(uploads, stored), bytes)
    return {
      id: `uploads/${stored}`,
      name,
      size: bytes.length,
      mediaType: mediaType || 'application/octet-stream',
      path: `uploads/${stored}`,
    }
  }

  // Store raw bytes through the same uploads path as stage-file/stage-image.
  // Used by POST /api/bot/upload. Returns the same value shape.
  function stageBytes({ bytes, name, mediaType, isImage }) {
    if (isImage && !IMAGE_TYPES.has(mediaType)) {
      throw fail('bot/refused', `image type "${mediaType || 'unknown'}" is not supported`)
    }
    if (!bytes || bytes.length === 0) throw fail('bot/invalid', 'file data is empty')
    if (bytes.length > MAX_STAGE_BYTES) {
      throw fail('bot/refused', `file is too large (max ${MAX_STAGE_BYTES} bytes)`)
    }
    if (typeof workspaceDir !== 'string' || workspaceDir === '') {
      throw fail('bot/refused', 'no workspace is set')
    }
    const safe = safeUploadName(name, isImage ? 'image' : 'file')
    const uploads = join(workspaceDir, 'uploads')
    mkdirSync(uploads, { recursive: true })
    const stem = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const dot = safe.lastIndexOf('.')
    const stored = dot > 0 ? `${stem}${safe.slice(dot)}` : stem
    writeFileSync(join(uploads, stored), bytes)
    return {
      id: `uploads/${stored}`,
      name: safe,
      size: bytes.length,
      mediaType: mediaType || 'application/octet-stream',
      path: `uploads/${stored}`,
    }
  }

  function resumeTurn(body) {
    const botId = botNameFrom(body.botId)
    if (botId === '') throw fail('bot/invalid', 'bot id must be given')
    if (!data.getBot(botId)) throw fail('bot/not-found', `no such bot "${botId}"`)
    let group = null
    let key = null
    const roomId = roomNameFrom(body.roomId)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    if (sessionId !== '') {
      key = parseSessionKey(sessionId)
      if (key !== null) group = key.kind === 'dm' ? ensureDmGroup(key.name) : key.name
    }
    if (group === null && roomId !== '') {
      const roomKey = parseSessionKey(roomId)
      group = roomKey !== null ? (roomKey.kind === 'dm' ? dmGroupName(roomKey.name) : roomKey.name) : roomId
    }
    if (group === null) group = ensureDmGroup(botId)
    const groupRow = data.getGroup(group)
    if (!groupRow) throw fail('bot/not-found', `no such group "${group}"`)
    if (hasRunningTurn(group)) {
      throw fail('bot/refused', 'this turn is still running; wait for it to finish or stop it first')
    }
    const current = turns.get(group)
    // The user's last message to this bot in this chat (you:<bot> or you).
    const rows = data.messageRows(group, { limit: 200, part: 'all' })
    let userRow = null
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i]
      if (row.author === `you:${botId}` || row.author === 'you') { userRow = row; break }
    }
    if (!userRow) return { resumed: false, reason: 'no unanswered message' }
    const turnId = userRow.turnId
    const replies = turnId ? data.turnReplies(group, turnId) : []
    const replied = turnId !== null && turnId !== undefined && replies.some((r) => r.bot === botId || r.author === botId)
    // turnReplies returns {bot,text}; check both shapes defensively.
    const botReplied = replies.some((r) => (r.bot ?? r.author) === botId)
    if (botReplied) return { resumed: false, reason: 'already answered' }
    if (current && current.turnId === turnId && current.phase === 'done') {
      return { resumed: false, reason: 'already finished' }
    }
    // Re-run without appending a duplicate user row; same turn id keeps
    // the retry attached to the same user message.
    startTurn({ group, bots: [botId], text: userRow.text, turnId, appendUser: false })
    return { resumed: true, turnId }
  }

  function exchangeList(body) {
    const a = botNameFrom(body.a)
    const b = botNameFrom(body.b)
    if (a === '' || b === '') throw fail('bot/invalid', 'both bots must be given')
    if (a === b) return []
    const groups = data.groupsForBot(a).filter((name) => data.isMember(name, b))
    const entries = []
    for (const group of groups) {
      for (const row of data.messageRows(group, { limit: 500 })) {
        if (row.author !== a && row.author !== b) continue
        entries.push({
          id: row.id,
          from: botIdOf(row.author),
          to: botIdOf(row.author === a ? b : a),
          text: row.text.slice(0, 4000),
          length: row.text.length,
          time: ms(row.createdAt),
          role: 'reply',
          roomId: roomIdOf(group),
        })
      }
    }
    entries.sort((x, y) => x.time - y.time || x.id - y.id)
    return entries.slice(-200)
  }

  function exchangeText(body) {
    const id = Number(body.id)
    if (!Number.isInteger(id)) throw fail('bot/invalid', 'message id must be given')
    const a = botNameFrom(body.a)
    const b = botNameFrom(body.b)
    const row = data.messageById(id)
    if (!row) return undefined
    if (a !== '' && b !== '' && row.author !== a && row.author !== b) return undefined
    return { text: row.text, whole: true, length: row.text.length }
  }

  function memoryForget(body) {
    const subject = memorySubject(body)
    void subject
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    const scope = botNameOf(body.scope)
    let notes = []
    if (data.memoryNotes) {
      // Rebuild from the subject the way memoryView does, then pick by text.
      const view = memoryView(body)
      notes = view.entries
    }
    const mine = notes.filter((e) => e.text === text && (scope === '' || e.scope === scope))
    if (mine.length === 0) throw fail('bot/not-found', 'no such note')
    const removed = data.deleteMemory(mine[0].id)
    if (!removed) throw fail('bot/not-found', 'no such note')
    bumpRoster()
    return memoryView(body)
  }

  function memoryPin(body) {
    const subject = memorySubject(body)
    void subject
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    const scope = botNameOf(body.scope)
    const view = memoryView(body)
    const mine = view.entries.filter((e) => e.text === text && (scope === '' || e.scope === scope))
    if (mine.length === 0) throw fail('bot/not-found', 'no such note')
    const updated = data.setMemoryPinned(mine[0].id, body.pin === true)
    if (!updated) throw fail('bot/not-found', 'no such note')
    bumpRoster()
    return memoryView(body)
  }

  function memoryHistory(body) {
    const subject = memorySubject(body)
    const limit = 50
    let rows
    if (subject.group) {
      rows = data.memoryChanges({ group: subject.group, before: body.before ?? null, limit: limit + 1 })
    } else {
      rows = data.memoryChanges({ bot: subject.bot, before: body.before ?? null, limit: limit + 1 })
    }
    const more = rows.length > limit ? rows[limit - 1].id : null
    const page = rows.slice(0, limit).map((row) => ({
      id: row.id,
      op: row.op === 'add' ? 'add' : row.op === 'remove' ? 'remove' : 'replace',
      scope: row.scope,
      text: row.text,
      by: row.by,
      time: ms(row.createdAt),
      restored: row.undone === true,
      noteId: row.noteId,
      bot: row.bot,
      group: row.group,
    }))
    return { rows: page, more }
  }

  function memoryRestore(body) {
    const subject = memorySubject(body)
    const changeId = body.id === undefined ? null : Math.trunc(Number(body.id))
    const result = subject.group
      ? data.undoMemoryChange({ bot: null, group: subject.group, changeId: Number.isFinite(changeId) ? changeId : null })
      : data.undoMemoryChange({ bot: subject.bot, changeId: Number.isFinite(changeId) ? changeId : null })
    if (!result) throw fail('bot/not-found', 'no memory change to undo')
    bumpRoster()
    return memoryView(body)
  }

  function newPartRpc(body) {
    const botId = botNameFrom(body.botId)
    if (botId === '') throw fail('bot/invalid', 'bot id must be given')
    if (!data.getBot(botId)) throw fail('bot/not-found', `no such bot "${botId}"`)
    const group = ensureDmGroup(botId)
    if (hasRunningTurn(group)) {
      throw fail('bot/refused', 'wait for the current turn to finish before starting a new part')
    }
    const part = data.startNewPart(group)
    bumpRoster()
    return { botId, part, partIndex: part, sessionId: sessionKey('dm', botId) }
  }

  function groupNewPartRpc(body) {
    const roomId = roomNameFrom(body.roomId)
    if (roomId === '') throw fail('bot/invalid', 'room id must be given')
    const key = parseSessionKey(roomId)
    const groupName = key !== null ? (key.kind === 'dm' ? dmGroupName(key.name) : key.name) : roomId
    const groupRow = data.getGroup(groupName)
    if (!groupRow) throw fail('bot/not-found', `no such group "${groupName}"`)
    let targets
    if (Array.isArray(body.botIds) && body.botIds.length > 0) {
      targets = body.botIds.map((v) => botNameFrom(v)).filter((v) => v !== '')
    } else {
      targets = data.listMembers(groupName).map((row) => row.bot)
    }
    const switched = []
    const alreadyClean = []
    const skipped = []
    for (const botId of targets) {
      const dm = dmGroupName(botId)
      if (hasRunningTurn(groupName) || hasRunningTurn(dm)) {
        skipped.push({ botId, reason: 'busy' })
        continue
      }
      const before = data.currentPart(dm)
      const hasRows = data.messageRows(dm, { limit: 1, part: 'all' }).length > 0
      if (before > 0 || !hasRows) {
        // Already in a fresh part with nothing in it, or no chat yet.
        if (before > 0 && !hasRows) alreadyClean.push(botId)
        else if (hasRows) { data.startNewPart(dm); switched.push(botId) }
        else alreadyClean.push(botId)
        continue
      }
      data.startNewPart(dm)
      switched.push(botId)
    }
    bumpRoster()
    return { switched, alreadyClean, skipped, roomId: roomIdOf(groupName) }
  }

  function btwDelete(body) {
    const cardId = Number(body.cardId)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    let deleted = false
    if (Number.isInteger(cardId) && cardId > 0) {
      const row = data.messageById(cardId)
      if (row) {
        let ok = true
        if (sessionId !== '') {
          const key = parseSessionKey(sessionId)
          const group = key !== null ? (key.kind === 'dm' ? dmGroupName(key.name) : key.name) : sessionId
          ok = row.group === group
        }
        if (ok) deleted = data.deleteMessage(cardId) !== null
      }
    }
    if (deleted) { bumpRoster(); emitFeed('room', {}) }
    return { deleted, id: Number.isInteger(cardId) ? cardId : null }
  }

  function workspaceChanges(body) {
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    if (!Number.isInteger(body.seq)) throw fail('bot/invalid', 'seq must be given')
    const key = parseSessionKey(sessionId)
    if (key === null) throw fail('bot/invalid', 'unknown session')
    const group = key.kind === 'dm' ? dmGroupName(key.name) : key.name
    if (!data.getGroup(group)) throw fail('bot/not-found', `no such group "${group}"`)
    const message = data.messageById(body.seq)
    if (!message || message.group !== group) {
      return { sessionId, seq: body.seq, turn: null, total: 0, added: 0, deleted: 0, files: [] }
    }
    const turnId = message.turnId
    const calls = turnId ? data.toolCallsForTurn(group, turnId) : data.toolCallsSince(group, null)
    const seen = new Map()
    for (const call of calls) {
      if (call.name !== 'write_file') continue
      let path = ''
      try { path = JSON.parse(call.args)?.path ?? '' } catch { path = '' }
      if (typeof path !== 'string' || path === '') continue
      seen.set(path, call)
    }
    const turn = data.countTurnsBefore(group, body.seq)
    const files = []
    let index = 0
    for (const [path] of seen) {
      let exists = false
      let size = 0
      let text = null
      let binary = false
      let oversized = false
      if (typeof workspaceDir === 'string' && workspaceDir !== '') {
        try {
          const full = resolveInside(workspaceDir, path)
          const info = statSync(full)
          if (info.isFile()) {
            exists = true
            size = info.size
            if (size > MAX_FILE_BYTES) oversized = true
            else {
              const buf = readFileSync(full)
              if (buf.includes(0)) binary = true
              else text = buf.toString('utf8')
            }
          }
        } catch { exists = false }
      }
      const call = seen.get(path)
      void call
      files.push({
        index,
        path,
        display: path,
        added: 0,
        deleted: 0,
        binary,
        oversized,
        exists,
        size,
        text,
      })
      index += 1
    }
    if (body.index !== undefined && body.index !== null) {
      const idx = Number(body.index)
      const file = files.find((f) => f.index === idx) ?? null
      if (!file) throw fail('bot/stale', 'this file diff is no longer available')
      if (file.binary) return { kind: 'binary', path: file.path }
      if (file.oversized) return { kind: 'oversized', path: file.path }
      if (!file.exists) {
        return { kind: 'missing', message: 'this file is no longer on disk', path: file.path }
      }
      const hunks = file.text === null ? [] : [{
        oldStart: 1,
        newStart: 1,
        oldLines: 0,
        newLines: file.text.split('\n').length,
        lines: file.text.split('\n').map((line) => `+${line}`),
      }]
      return {
        kind: 'text',
        path: file.path,
        before: false,
        after: true,
        coarse: true,
        truncated: false,
        hunks,
      }
    }
    return {
      sessionId,
      seq: body.seq,
      turn,
      total: files.length,
      added: 0,
      deleted: 0,
      files: files.map((f) => ({
        index: f.index,
        path: f.path,
        display: f.display,
        added: f.added,
        deleted: f.deleted,
        binary: f.binary,
        oversized: f.oversized,
        exists: f.exists,
        size: f.size,
      })),
    }
  }

  function startTurn({ group, bots, text, onReply = null, onComplete = null, turnId: givenTurnId = null, appendUser = true }) {
    const turnId = givenTurnId ?? newTurnId()
    if (appendUser) for (const bot of bots) data.appendMessage(group, `you:${bot}`, text, turnId)
    const groupRow = data.getGroup(group)
    const mode = groupRow?.replyMode ?? 'admin'
    for (const bot of bots) {
      turnControllers.set(botTurnKey(group, bot), new AbortController())
      stoppedBots.delete(botTurnKey(group, bot))
    }
    turns.set(group, {
      turnId,
      mode,
      phase: 'thinking',
      next: bots.slice(),
      bots: bots.map((bot) => ({ botId: bot, phase: 'thinking', tool: null })),
    })
    recordRunningTurn(group, bots, turnId)
    // A long turn may sit quiet (one slow model call) for longer than the
    // stale limit, so keep its rows fresh while it runs.
    const keepAlive = setInterval(() => touchRunningTurn(group, bots, turnId), 60_000)
    keepAlive.unref?.()
    noteProgress()
    const task = (async () => {
      const replied = new Set()
      try {
        const signalFor = (bot) => turnControllers.get(botTurnKey(group, bot))?.signal ?? null
        const combine = bots.length === 1 ? signalFor(bots[0]) : null
        for await (const reply of run({
          group, bots, message: text, turnId, onProgress: applyProgress,
          signal: combine,
          stopBot: (bot) => stoppedBots.has(botTurnKey(group, bot)),
        })) {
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
                failedEntry.phase = reply.stopped === true ? 'stopped' : 'error'
                failedEntry.tool = null
              }
              current.phase = reply.stopped === true ? 'stopped' : 'error'
              current.next = current.next.filter((bot) => bot !== reply.bot)
            } else {
              const done = current.bots.findIndex((entry) => entry.botId === reply.bot)
              if (done >= 0) current.bots.splice(done, 1)
              current.next = current.next.filter((bot) => bot !== reply.bot)
              if (current.bots.length > 0 && current.phase !== 'error') current.phase = 'thinking'
            }
          }
          emitFeed('room', { roomId: roomIdOf(group) })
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
        clearInterval(keepAlive)
        // The store rows go with the turn, however it ended: done, failed
        // or stopped. The error/stopped record stays in the map as before.
        forgetRunningTurn(group, bots, turnId)
        // The record exactly as it stands at the end, and the bots that
        // never answered: the one completion a surface (the plain page's
        // reply stream) ends its wait on, so it fires once however the
        // turn ended. Snapshotted before any clear, so a cleared turn
        // still reports an empty, finished record.
        let final = null
        const current = turns.get(group)
        if (current && current.turnId === turnId) {
          const stopped = current.bots.some((entry) => entry.phase === 'stopped') || current.phase === 'stopped'
          const failed = current.phase === 'error' || current.phase === 'stopped' || current.bots.length > 0
          if (failed) {
            for (const entry of current.bots) {
              if (entry.phase !== 'stopped') entry.phase = 'error'
            }
            current.phase = stopped && !current.bots.some((entry) => entry.phase === 'error') ? 'stopped' : 'error'
            current.next = []
          } else {
            current.phase = 'done'
            current.next = []
          }
          final = buildTurnMap(data, { [group]: current })[group] ?? null
          if (!failed) turns.delete(group)
        }
        const unanswered = bots.filter((bot) => !replied.has(bot))
        for (const bot of bots) {
          turnControllers.delete(botTurnKey(group, bot))
          stoppedBots.delete(botTurnKey(group, bot))
        }
        bump()
        emitFeed('room', { roomId: roomIdOf(group) })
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
        const roomId = roomNameFrom(typeof body.roomId === 'string' ? body.roomId : '')
        return roomChatPage(data, roomId)
      }
      case 'send': {
        const key = parseSessionKey(body.sessionId)
        if (key === null) throw fail('bot/invalid', 'unknown session')
        let text = typeof body.text === 'string' ? body.text.trim() : ''
        const stagedIds = [...(Array.isArray(body.images) ? body.images : []), ...(Array.isArray(body.files) ? body.files : [])]
          .filter((value) => typeof value === 'string' && value !== '')
        for (const stagedId of stagedIds) {
          if (typeof workspaceDir !== 'string' || workspaceDir === '' || !existsSync(join(workspaceDir, stagedId))) {
            throw fail('bot/refused', `staged file "${stagedId}" is not on disk`)
          }
        }
        if (stagedIds.length > 0 && text === '') {
          // Attachments reach the store only as staged files under uploads/;
          // a name line keeps the message row readable in the log.
          text = stagedIds.map((id) => basename(id)).join(', ')
        }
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
        if (!Number.isInteger(id) || (choice !== 'allow' && choice !== 'reject' && choice !== 'always')) {
          throw fail('bot/invalid', 'approval and choice must be given')
        }
        if (!approvals) throw fail('bot/not-found', 'no approval is waiting')
        // 'always' is the card's third button: answer as allow and write a
        // bot rule (scope bot, this tool, this group) for future calls.
        const done = choice === 'always'
          ? approvals.answerAlways(id)
          : approvals.answer(id, choice === 'allow')
        if (!done) throw fail('bot/not-found', `no pending approval ${id}`)
        if (choice === 'always') bumpRoster()
        return true
      }
      case 'stop-chat':
        return stopChat(body)
      case 'stop-member-work':
        return stopMemberWork(body)
      case 'stop-room-work':
        return stopRoomWork(body)
      case 'delete-bot':
        return deleteBot(body)
      case 'duplicate-bot': {
        const copy = duplicateBot(body)
        return copy
      }
      case 'set-main':
        return setMain(body)
      case 'delete-room':
        return deleteRoom(body)
      case 'changes-check':
        return changesCheck(body)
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
      case 'file-text':
        return fileText(body)
      case 'workspace-list':
        return workspaceList(body)
      case 'workspace-read':
        return workspaceRead(body)
      case 'workspace-open':
      case 'workspace-search':
      case 'workspace-watch':
      case 'workspace-unwatch':
      case 'side-app-open':
        // No such backend here; the panel tolerates the refusal (watch/search
        // failures are swallowed) and an open-in-app click reports it.
        throw fail('bot/refused', 'that workspace action is not available')
      case 'room-progress':
        return roomProgress(body)
      case 'earlier':
        return earlierPage(data, body.sessionId, body.cursor)
      case 'group-rows': {
        const roomId = roomNameFrom(typeof body.roomId === 'string' ? body.roomId : '')
        const key = parseSessionKey(roomId)
        const group = key !== null ? (key.kind === 'dm' ? dmGroupName(key.name) : key.name) : roomId
        const from = typeof body.from === 'number' ? body.from : Number(body.from)
        if (!Number.isFinite(from)) throw fail('bot/invalid', 'group-rows needs a from row')
        const to = body.to === undefined ? undefined : Number(body.to)
        return groupRowsPage(data, group, { from, to })
      }
      case 'task-note':
        return taskNote(body)
      case 'task-cancel':
        return taskCancel(body)
      case 'usage':
        return usageView(body)
      case 'run-stats':
        return runStats(body)
      case 'schedules':
        return scheduleView()
      case 'schedule-create':
        return scheduleCreate(body)
      case 'schedule-delete':
        return scheduleDelete(body)
      case 'schedule-pause':
        return schedulePause(body)
      case 'schedule-run':
        return scheduleRun(body)
      case 'schedule-enable':
        return scheduleEnable()
      case 'schedule-test':
        return { result: { outcome: 'error', error: 'scheduled tasks do not run yet', durationMs: 0 } }
      case 'settings-view':
        return settings ?? settingsView({ workDir: workspaceDir })
      case 'providers': {
        // The reference Models page reads one provider list. fx-bot has one
        // model source: the OPENAI_API_KEY and the model the bots resolve to
        // (their own model, FX_MODEL, else deepseek-chat). Show that one
        // provider with its real models and key presence; no key is written
        // here and no provider can be added, so the page's add/save calls
        // still fail with the honest "does not serve" error.
        const view = settings ?? settingsView({ workDir: workspaceDir })
        const names = new Set()
        for (const bot of data.listBots()) {
          const name = resolvedModel(bot)
          if (name) names.add(name)
        }
        if (view.defaultModel) names.add(view.defaultModel)
        const hasKey = typeof process.env.OPENAI_API_KEY === 'string' && process.env.OPENAI_API_KEY.trim() !== ''
        return {
          available: true,
          addable: [],
          protocols: [],
          providers: [{
            id: 'fx-bot',
            name: 'fx-bot',
            models: [...names].map((name) => ({ id: name, name })),
            key: { configured: hasKey, writable: false },
            auth: 'api-key',
            custom: false,
            preset: true,
          }],
        }
      }
      case 'models': {
        const view = settings ?? settingsView({ workDir: workspaceDir })
        const byRef = new Map()
        const add = (ref) => {
          if (ref && !byRef.has(ref)) byRef.set(ref, { ref, label: ref, name: ref })
        }
        for (const bot of data.listBots()) add(resolvedModel(bot))
        add(view.defaultModel)
        return { models: [...byRef.values()] }
      }
      case 'folders': {
        // The reference folder picker reads a folder list. fx-bot works in
        // one workspace folder, so list that folder only.
        const view = settings ?? settingsView({ workDir: workspaceDir })
        return { folders: [{ path: view.workspaceDir, name: 'Workspace', current: true }] }
      }
      case 'memory-view':
        return memoryView(body)
      case 'memory-ask':
        return memoryAsk(body)
      case 'memory-forget':
        return memoryForget(body)
      case 'memory-pin':
        return memoryPin(body)
      case 'memory-history':
        return memoryHistory(body)
      case 'memory-restore':
        return memoryRestore(body)
      case 'new-part':
        return newPartRpc(body)
      case 'group-new-part':
        return groupNewPartRpc(body)
      case 'resume':
        return resumeTurn(body)
      case 'btw-delete':
        return btwDelete(body)
      case 'answer-question': {
        // fx-bot has no question type and never creates one; state has
        // questions:{} and nothing writes a question. Answer truthfully:
        // there is no waiting question. The caller treats a throw as a
        // failed card answer and shows the error; a silent ok would lie.
        throw fail('bot/not-found', 'no waiting question in this chat')
      }
      case 'dismiss-question':
      case 'dismiss-view':
        return { dismissed: true }
      case 'view-reply':
        // fx-bot keeps no view state (views:{}, resolvedViews:{}); nothing
        // waits for a view answer. Say so plainly instead of faking it.
        return { applied: false, reason: 'no view is waiting' }
      case 'session-page':
        return sessionPage(body)
      case 'stage-image':
        return stageUpload(body, true)
      case 'stage-file':
        return stageUpload(body, false)
      case 'exchange':
        return exchangeList(body)
      case 'exchange-text':
        return exchangeText(body)
      case 'workspace-changes':
        return workspaceChanges(body)
      case 'capability-save': {
        const name = botNameOf(body.name)
        const tool = botNameOf(body.tool) || botNameOf(body.name)
        if (name === '' || tool === '') throw fail('bot/invalid', 'capability name must not be empty')
        const effect = botNameOf(body.effect)
        if (effect !== '' && effect !== 'ask' && effect !== 'allow' && effect !== 'deny') {
          throw fail('bot/invalid', 'effect must be ask, allow or deny')
        }
        const effectValue = effect === '' ? 'allow' : effect
        // body.group names the group the rule belongs to; a rule with no
        // group falls back to every group the bot is in, else its dm group.
        const botId = botNameFrom(body.botId ?? body.bot)
        const groupName = roomNameFrom(body.group)
        const groups = groupName !== ''
          ? [groupName]
          : botId !== ''
            ? (data.groupsForBot(botId).length > 0 ? data.groupsForBot(botId) : [dmGroupName(botId)])
            : data.listGroups().filter((group) => !group.name.startsWith('dm-')).map((group) => group.name)
        if (groups.length === 0) throw fail('bot/not-found', 'no group to save the capability in')
        for (const group of groups) {
          if (!data.getGroup(group)) throw fail('bot/not-found', `no such group "${group}"`)
          try {
            data.setPermission({ scope: 'group', group, tool, effect: effectValue })
          } catch (error) { throw storeError(error) }
        }
        bumpRoster()
        return true
      }
      case 'capability-delete': {
        const name = botNameOf(body.name)
        const tool = botNameOf(body.tool) || name
        if (name === '' || tool === '') throw fail('bot/invalid', 'capability name must not be empty')
        const groupName = roomNameFrom(body.group)
        const scope = botNameOf(body.scope)
        let removed = false
        try {
          if (groupName !== '' && scope === 'bot') {
            removed = data.deletePermission({ scope: 'bot', group: groupName, bot: botNameFrom(body.botId ?? body.bot), tool })
          } else if (groupName !== '') {
            removed = data.deletePermission({ scope: 'group', group: groupName, tool })
          } else {
            for (const rule of data.listPermissions()) {
              if (rule.tool === tool || (tool === '' && rule.tool === '')) {
                if (data.deletePermission({ scope: rule.scope, group: rule.group, bot: rule.bot, tool: rule.tool })) removed = true
              }
            }
          }
        } catch (error) { throw storeError(error) }
        bumpRoster()
        return removed
      }
      case 'capability-approve': {
        const name = botNameOf(body.name)
        const tool = botNameOf(body.tool) || name
        if (name === '' || tool === '') throw fail('bot/invalid', 'capability name must not be empty')
        const groupName = roomNameFrom(body.group)
        const groups = groupName !== ''
          ? [groupName]
          : data.listGroups().filter((group) => !group.name.startsWith('dm-')).map((group) => group.name)
        if (groups.length === 0) throw fail('bot/not-found', 'no group to approve the capability in')
        for (const group of groups) {
          if (!data.getGroup(group)) throw fail('bot/not-found', `no such group "${group}"`)
          try {
            data.setPermission({ scope: 'group', group, tool, effect: 'allow' })
          } catch (error) { throw storeError(error) }
        }
        bumpRoster()
        return true
      }
      case 'bot-capability': {
        const botId = botNameFrom(body.botId ?? body.bot)
        if (botId === '') throw fail('bot/invalid', 'bot id must not be empty')
        if (!data.getBot(botId)) throw fail('bot/not-found', `no such bot "${botId}"`)
        const name = botNameOf(body.name)
        const tool = botNameOf(body.tool) || name
        if (name === '' || tool === '') throw fail('bot/invalid', 'capability name must not be empty')
        const mode = botNameOf(body.mode) || 'always'
        const attached = body.attached === true
        const groupName = roomNameFrom(body.group)
        const groups = groupName !== ''
          ? [groupName]
          : (data.groupsForBot(botId).length > 0 ? data.groupsForBot(botId) : [dmGroupName(botId)])
        // attached + always/on: allow. catalog: ask (loaded on demand, so
        // it still asks). off / detached: ask, the default - the caller
        // shows 'off' but no rule is written, so pre-existing rules stay.
        let effect = null
        if (attached && (mode === 'always' || mode === 'on')) effect = 'allow'
        else if (attached && mode === 'catalog') effect = 'ask'
        for (const group of groups) {
          if (!data.getGroup(group)) throw fail('bot/not-found', `no such group "${group}"`)
          if (effect === 'allow' || effect === 'ask') {
            try {
              data.setPermission({ scope: 'bot', group, bot: botId, tool, effect })
            } catch (error) { throw storeError(error) }
          }
        }
        bumpRoster()
        return true
      }
      case 'set-prefs': {
        const prefs = kvPrefs(data)
        const bodyObj = body && typeof body === 'object' ? body : {}
        if (Object.hasOwn(bodyObj, 'appearance')) {
          try { prefs.appearance = readAppearance(patchAppearance(prefs.appearance ?? {}, bodyObj.appearance ?? {})) }
          catch (e) { if (e instanceof AppearanceError) throw fail('bot/invalid', e.message); throw e }
        }
        if (Object.hasOwn(bodyObj, 'themes')) {
          const themes = bodyObj.themes ?? {}
          if (themes === null || typeof themes !== 'object' || Array.isArray(themes)) throw fail('bot/invalid', 'themes must be an object')
          const next = { ...(prefs.themes ?? {}) }
          for (const [id, theme] of Object.entries(themes)) {
            if (theme === null) delete next[id]
            else {
              if (typeof id !== 'string' || !/^my-[a-z0-9-]{1,28}$/.test(id)) throw fail('bot/invalid', `theme id "${id}" must start with "my-"`)
              // A rename may send only the new label; merge with the saved theme.
              const merged = (next[id] && typeof next[id] === 'object' && !Array.isArray(next[id]))
                ? { ...next[id], ...theme }
                : theme
              try { next[id] = cleanTheme(merged) } catch (e) { if (e instanceof AppearanceError) throw fail('bot/invalid', e.message); throw e }
            }
          }
          if (Object.keys(next).length > 32) throw fail('bot/invalid', 'at most 32 custom themes')
          prefs.themes = next
        }
        if (Object.hasOwn(bodyObj, 'theme')) {
          const themeId = bodyObj.theme
          const known = themeId === null || Object.hasOwn(BUILT_IN_THEMES, themeId) || (prefs.themes && Object.hasOwn(prefs.themes, themeId))
          if (!known && themeId !== null) throw fail('bot/invalid', `unknown theme "${themeId}"`)
          if (themeId === null) delete prefs.theme; else prefs.theme = themeId
        }
        if (Object.hasOwn(bodyObj, 'accent')) {
          const a = bodyObj.accent
          if (a === null) delete prefs.accent
          else if (typeof a === 'string' && /^#[0-9a-f]{6}$/i.test(a)) prefs.accent = a.toLowerCase()
          else throw fail('bot/invalid', 'accent must be a #rrggbb color or null')
        }
        for (const [key, value] of Object.entries(bodyObj)) {
          if (['appearance','themes','theme','accent'].includes(key)) continue
          if (key === 'width' || key === 'flatWidth') {
            if (value === null || value === undefined) { delete prefs[key]; continue }
            const n = Number(value); if (!Number.isInteger(n) || n < 50 || n > 100) throw fail('bot/invalid', `${key} must be 50-100`)
            prefs[key] = n; continue
          }
          if (key === 'backgroundAfterSec') {
            if (value === null || value === undefined || value === '') { delete prefs.backgroundAfterSec; continue }
            const n = Number(value); if (!Number.isInteger(n) || n < 0 || n > 86400) throw fail('bot/invalid', 'backgroundAfterSec must be 0-86400 seconds, or empty for no limit')
            prefs.backgroundAfterSec = n; continue
          }
          if (key === 'memoryLimits' && value && typeof value === 'object') {
            const limits = { ...(prefs.memoryLimits ?? {}) }
            for (const [scope, v] of Object.entries(value)) {
              if (v === null || v === undefined || v === '') { delete limits[scope]; continue }
              const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 10000000) throw fail('bot/invalid', 'memoryLimits values must be a non-negative integer, or empty for no limit')
              limits[scope] = n
            }
            prefs.memoryLimits = limits; continue
          }
          if (value === undefined) { delete prefs[key]; continue }
          prefs[key] = value
        }
        data.setKv('prefs', prefs)
        bumpRoster()
        return prefs
      }
      case 'rename-theme':
      case 'theme-rename':
      case 'update-theme':
      case 'theme-update': {
        const prefs = kvPrefs(data)
        const bodyObj = body && typeof body === 'object' ? body : {}
        const id = bodyObj.id ?? bodyObj.themeId ?? bodyObj.theme ?? bodyObj.key
        const newLabel = bodyObj.label ?? bodyObj.name ?? bodyObj.newName ?? bodyObj.title ?? bodyObj.newLabel
        if (typeof id !== 'string' || !/^my-[a-z0-9-]{1,28}$/.test(id)) throw fail('bot/invalid', `theme id "${id}" must start with "my-"`)
        if (!prefs.themes || !Object.hasOwn(prefs.themes, id)) throw fail('bot/not-found', `no such theme "${id}"`)
        if (typeof newLabel !== 'string' || newLabel.trim() === '') throw fail('bot/invalid', 'a theme needs a name')
        const merged = { ...prefs.themes[id], label: newLabel.trim() }
        try { prefs.themes[id] = cleanTheme(merged) } catch (e) { if (e instanceof AppearanceError) throw fail('bot/invalid', e.message); throw e }
        data.setKv('prefs', prefs)
        bumpRoster()
        return prefs
      }
      case 'background-add': {
        const image = typeof body.image === 'string' ? body.image : ''
        if (!image.startsWith('data:image/')) throw fail('bot/invalid', 'background-add needs an image data URL')
        if (image.length > 16 * 1024 * 1024) throw fail('bot/invalid', 'background image is too large')
        const id = createHash('sha256').update(image).digest('hex')
        data.saveBackground(id, image)
        bumpRoster()
        return id
      }
      case 'background-picture': {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!IMAGE_ID.test(id)) throw fail('bot/invalid', 'background-picture needs a 64-hex id')
        const image = data.getBackground(id)
        if (!image) throw fail('bot/not-found', `no background "${id}"`)
        return { image }
      }
      case 'set-chat-background': {
        const target = body.botId ? botNameFrom(body.botId) : body.roomId ? roomNameFrom(body.roomId) : ''
        if (target === '') throw fail('bot/invalid', 'set-chat-background needs botId or roomId')
        const map = data.getKv('chatBackgrounds', {})
        const bg = body.background ?? null
        if (bg && typeof bg === 'object') { try { map[target] = cleanBackground(bg) } catch (e) { if (e instanceof AppearanceError) throw fail('bot/invalid', e.message); throw e } }
        else map[target] = bg
        data.setKv('chatBackgrounds', map)
        bumpRoster()
        return map
      }
      case 'add-agent': {
        const name = botNameOf(body.name)
        if (name === '') throw fail('bot/invalid', 'agent name must not be empty')
        let bot
        try { bot = data.getBot(name) ?? data.createBot({ name, instructions: typeof body.instructions === 'string' && body.instructions.trim() !== '' ? body.instructions : defaultInstructions(name), model: body.model ?? null }) }
        catch (error) { throw storeError(error) }
        const preset = typeof body.agentPreset === 'string' && body.agentPreset !== '' ? body.agentPreset : null
        if (preset) { const per = data.getKv('agentPresets', {}); per[name] = preset; data.setKv('agentPresets', per) }
        try { ensureDmGroup(name) } catch {}
        bumpRoster()
        const entry = botEntry(data, bot)
        return { ...entry, sessions: [sessionKey('dm', name)], sessionId: sessionKey('dm', name) }
      }
      case 'presets': {
        const per = data.getKv('agentPresets', {})
        const list = data.listBots().map((b) => ({ id: b.name, name: b.name, description: '', broken: false, isDefault: false }))
        const def = kvPrefs(data).defaultBotPreset ?? null
        return { presets: list, dsBotDefault: def ? def : (list[0]?.name ?? null), agentPresets: per, defaultPreset: def }
      }
      case 'engine-presets-list': {
        const rev = data.getKv('enginePresetsRevision', 1)
        const def = data.getKv('enginePresetsDefault', 'standard') || 'standard'
        const ids = ['standard','ptc','minimal','cordis']
        const presets = ids.map((id) => ({ id, isDefault: id === def, broken: false, title: id }))
        return { presets, revision: rev, writable: true, available: true }
      }
      case 'engine-presets-default': {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!['standard','ptc','minimal','cordis'].includes(id)) throw fail('bot/invalid', `unknown preset "${id}"`)
        const rev = data.getKv('enginePresetsRevision', 1)
        if (body.expectedRevision !== undefined && body.expectedRevision !== rev) throw fail('bot/refused', 'preset revision changed; reload the list')
        data.setKv('enginePresetsDefault', id)
        data.setKv('enginePresetsRevision', rev + 1)
        bumpRoster()
        const ids = ['standard','ptc','minimal','cordis']
        return { presets: ids.map((x) => ({ id: x, isDefault: x === id, broken: false, title: x })), revision: rev + 1, writable: true, available: true, id }
      }
      case 'engine-presets-read': {
        const id = typeof body.id === 'string' ? body.id : 'standard'
        const titles = { standard: 'Standard', ptc: 'PTC', minimal: 'Minimal', cordis: 'Cordis' }
        return { content: `# ${titles[id] ?? id}\n\nPreset "${id}" selected in fx-bot.\n`, title: titles[id] ?? id, id }
      }
      case 'engine-account-state': {
        const hasKey = (typeof process.env.DEEPSEEK_API_KEY === 'string' && process.env.DEEPSEEK_API_KEY.trim() !== '') || (typeof process.env.OPENAI_API_KEY === 'string' && process.env.OPENAI_API_KEY.trim() !== '')
        const signedIn = data.getKv('engineAccountSignedIn', false) === true
        const status = signedIn || hasKey ? 'credential-stored' : 'signed-out'
        const profile = signedIn || hasKey ? { status: 'ready', value: { name: 'fx-bot account', contact: '', avatarUrl: null } } : { status: 'unavailable', value: null }
        return { available: true, view: { status, attempt: null }, profile, balance: { status: 'unavailable', value: null, wallets: [], bonusWallets: [] } }
      }
      case 'engine-account-signin': {
        data.setKv('engineAccountSignedIn', true)
        bumpRoster()
        return { available: true, view: { status: 'credential-stored', attempt: null }, profile: { status: 'ready', value: { name: 'fx-bot account', contact: '', avatarUrl: null } }, balance: { status: 'unavailable', value: null, wallets: [], bonusWallets: [] } }
      }
      case 'engine-account-cancel': return { available: true, view: { status: data.getKv('engineAccountSignedIn', false) ? 'credential-stored' : 'signed-out', attempt: null } }
      case 'engine-account-signout': {
        data.setKv('engineAccountSignedIn', false)
        bumpRoster()
        return { available: true, view: { status: 'signed-out', attempt: null }, profile: { status: 'unavailable', value: null }, balance: { status: 'unavailable', value: null, wallets: [], bonusWallets: [] } }
      }
      case 'engine-account-running-tasks': return { running: false, unknown: false }
      case 'engine-settings-list': {
        const stored = data.getKv('engineSettings', {})
        const rev = data.getKv('engineSettingsRevision', 1)
        const boolS = (def) => ({ type: 'boolean', meta: { default: def } })
        const numS = (def) => ({ type: 'number', meta: { default: def } })
        const strS = (def) => ({ type: 'string', meta: { default: def } })
        const mk = (ns, base, schema) => ({ ns, revision: rev, schema, value: stored[ns] ?? {}, base, user: stored[ns] ?? {}, secrets: [] })
        const namespaces = [
          mk('agent-loop', { maxParallelToolCalls: 4, maxTurns: 100 }, { type: 'object', dict: { maxParallelToolCalls: { type: 'natural', meta: { default: 4, title: 'Max parallel tool calls', min: 1, max: 32 } }, maxTurns: { type: 'natural', meta: { default: 100, title: 'Max turns', min: 1, max: 1000 } } } }),
          mk('bash-sandbox', { cwd: '', timeoutMs: 120000, maxOutputBytes: 1048576 }, { type: 'object', dict: { cwd: strS(''), timeoutMs: numS(120000), maxOutputBytes: numS(1048576) } }),
          mk('bash-local', { cwd: '', timeoutMs: 120000, maxOutputBytes: 1048576 }, { type: 'object', dict: { cwd: strS(''), timeoutMs: numS(120000), maxOutputBytes: numS(1048576) } }),
          mk('pwsh-sandbox', { cwd: '', timeoutMs: 120000, maxOutputBytes: 1048576 }, { type: 'object', dict: { cwd: strS(''), timeoutMs: numS(120000), maxOutputBytes: numS(1048576) } }),
          mk('pwsh-local', { cwd: '', timeoutMs: 120000, maxOutputBytes: 1048576 }, { type: 'object', dict: { cwd: strS(''), timeoutMs: numS(120000), maxOutputBytes: numS(1048576) } }),
          mk('web-search-deepseek', { maxUses: 5 }, { type: 'object', dict: { maxUses: { type: 'natural', meta: { default: 5, title: 'Max searches per request', min: 0, max: 100 } } } }),
          mk('web-deepseek-api', { count: 10, searchRequestsPerSecond: 5, sendOriginalQuestion: true, searchBilling: 'auto', fetchBilling: 'auto', searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api', searchApiKeyEnv: '', fetchApiKeyEnv: '', searchBaseURL: '', fetchBaseURL: '' }, { type: 'object', dict: { count: { type: 'natural', meta: { default: 10, title: 'Results per search', min: 0, max: 100 } }, searchRequestsPerSecond: numS(5), sendOriginalQuestion: boolS(true), searchBilling: strS('auto'), fetchBilling: strS('auto'), searchProvider: strS('deepseek-search-api'), fetchProvider: strS('deepseek-fetch-api'), searchApiKeyEnv: strS(''), fetchApiKeyEnv: strS(''), searchBaseURL: strS(''), fetchBaseURL: strS('') } }),
          mk('web', { searchProvider: 'auto', fetchProvider: 'auto', searchBilling: 'auto', fetchBilling: 'auto' }, { type: 'object', dict: { searchProvider: strS('auto'), fetchProvider: strS('auto'), searchBilling: strS('auto'), fetchBilling: strS('auto') } }),
          mk('subagent', { maxDepth: 2, maxActive: 4 }, { type: 'object', dict: { maxDepth: { type: 'natural', meta: { default: 2, min: 0 } }, maxActive: { type: 'natural', meta: { default: 4, min: 1 } } } }),
          mk('subagent-model-selection-settings', { enabled: false, selectedKeys: [] }, { type: 'object', dict: { enabled: boolS(false), allowModelSelection: boolS(false) } }),
        ]
        return { namespaces, writable: true, documentPath: null, revision: rev, available: true }
      }
      case 'engine-settings-mutate': {
        const ns = typeof body.ns === 'string' ? body.ns : ''
        if (ns === '') throw fail('bot/invalid', 'engine-settings-mutate needs ns')
        const rev = data.getKv('engineSettingsRevision', 1)
        if (body.expectedRevision !== undefined && body.expectedRevision !== rev) throw fail('bot/refused', 'engine settings changed; reload')
        const stored = data.getKv('engineSettings', {})
        const next = { ...(stored[ns] ?? {}) }
        const ops = Array.isArray(body.ops) ? body.ops : []
        for (const op of ops) {
          if (!op || op.op !== 'set' || !Array.isArray(op.path) || op.path.length === 0) continue
          let cur = next
          for (let i = 0; i < op.path.length - 1; i += 1) { const k = op.path[i]; if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {}; cur = cur[k] }
          const last = op.path[op.path.length - 1]
          if (op.value === null) delete cur[last]; else cur[last] = op.value
        }
        stored[ns] = next
        data.setKv('engineSettings', stored)
        data.setKv('engineSettingsRevision', rev + 1)
        bumpRoster()
        return { ns, revision: rev + 1, value: next, base: {}, user: next, schema: { type: 'object', dict: {} }, secrets: [], writable: true }
      }
      case 'engine-web-providers': return { available: true, search: [{ id: 'deepseek-search-api', name: 'DeepSeek Search API' }, { id: 'deepseek-official', name: 'DeepSeek Official' }, { id: 'auto', name: 'Auto' }, { id: 'http', name: 'HTTP' }], fetch: [{ id: 'deepseek-fetch-api', name: 'DeepSeek Fetch API' }, { id: 'deepseek-official', name: 'DeepSeek Official' }, { id: 'auto', name: 'Auto' }, { id: 'http', name: 'HTTP' }] }
      case 'engine-model-catalog': {
        const groups = [{ id: 'fx-bot', name: 'fx-bot', models: modelList(data, settings).map((m) => ({ id: m.ref, name: m.name })) }]
        return { partial: false, groups }
      }
      case 'engine-credentials-describe': {
        const refs = Array.isArray(body.refs) ? body.refs : []
        const creds = data.getKv('engineCredentials', {})
        const views = {}
        for (const ref of refs) views[ref] = { configured: Boolean(creds[ref]), writable: true, source: creds[ref] ? 'fx-bot store' : null, managedBy: 'fx-bot' }
        return { available: true, views }
      }
      case 'engine-credentials-set': {
        const ref = typeof body.ref === 'string' ? body.ref : ''
        if (!ref) throw fail('bot/invalid', 'credential ref must not be empty')
        const creds = data.getKv('engineCredentials', {})
        creds[ref] = typeof body.value === 'string' ? body.value : ''
        data.setKv('engineCredentials', creds)
        bumpRoster()
        return { available: true, ref }
      }
      case 'engine-credentials-unset': {
        const ref = typeof body.ref === 'string' ? body.ref : ''
        const creds = data.getKv('engineCredentials', {})
        delete creds[ref]
        data.setKv('engineCredentials', creds)
        bumpRoster()
        return { available: true, ref }
      }
      case 'engine-plugins-list': {
        const list = data.getKv('enginePlugins', [])
        return { available: true, bundles: Array.isArray(list) ? list : [], plugins: [], entries: [] }
      }
      case 'engine-plugins-inventory': {
        const list = data.getKv('enginePlugins', [])
        return { available: true, entries: Array.isArray(list) ? list : [], agentPresets: [], bundles: Array.isArray(list) ? list : [] }
      }
      case 'engine-plugins-toggle-bundle':
      case 'engine-plugins-toggle-plugin':
      case 'engine-plugins-exempt-version':
      case 'engine-plugins-install':
      case 'engine-plugins-remove':
      case 'engine-plugins-open-ui-dir': {
        const list = data.getKv('enginePlugins', [])
        const arr = Array.isArray(list) ? [...list] : []
        if (endpoint === 'engine-plugins-install' && typeof body.spec === 'string' && body.spec.trim() !== '') {
          arr.push({ name: body.spec.trim(), enabled: body.enabled !== false, installed: true, installedAt: Date.now() })
          data.setKv('enginePlugins', arr)
        }
        if (endpoint === 'engine-plugins-remove' && typeof body.name === 'string') {
          data.setKv('enginePlugins', arr.filter((b) => b.name !== body.name))
        }
        if ((endpoint === 'engine-plugins-toggle-bundle' || endpoint === 'engine-plugins-toggle-plugin') && body.enabled !== undefined) {
          const key = endpoint === 'engine-plugins-toggle-bundle' ? body.name : body.id
          const next = arr.map((b) => (b.name === key || b.id === key ? { ...b, enabled: Boolean(body.enabled) } : b))
          data.setKv('enginePlugins', next)
        }
        bumpRoster()
        return { available: true, bundles: data.getKv('enginePlugins', []), plugins: [], entries: data.getKv('enginePlugins', []), view: null }
      }
      case 'engine-inactive-sessions': return { available: true, sessions: [], days: data.getKv('inactiveSessionDays', null) }
      case 'engine-inactive-sessions-set': {
        const days = body.days === null || body.days === undefined ? null : Number(body.days)
        data.setKv('inactiveSessionDays', days)
        bumpRoster()
        return { available: true, sessions: [], days }
      }
      case 'engine-archived-sessions': return { available: true, sessions: [] }
      case 'engine-archived-sessions-unarchive': return { available: true, sessions: [] }
      case 'local-agents': {
        const stored = data.getKv('localAgents', null)
        if (stored && typeof stored === 'object') {
          const detected = Array.isArray(stored.detected) ? stored.detected : []
          const profiles = Array.isArray(stored.profiles) ? stored.profiles : []
          const custom = Array.isArray(stored.custom) ? stored.custom : []
          return { available: stored.available !== false, detected, profiles, custom }
        }
        return { available: true, detected: [], profiles: [], custom: [] }
      }
      case 'local-agent-accounts': {
        const view = data.getKv('localAgents', null)
        if (view && typeof view === 'object' && view.accounts) return view.accounts
        return { available: true, agents: [], accounts: [], views: {} }
      }
      case 'local-agent-models': {
        const route = typeof body.route === 'string' ? body.route : ''
        const stored = data.getKv('localAgentModels', {})
        const models = stored[route] ?? (route ? [{ id: 'default', name: `${route} default` }] : [])
        return { route, models, available: true }
      }
      case 'local-agent-add':
      case 'local-agent-update':
      case 'local-agent-remove':
      case 'local-agent-profile-add':
      case 'local-agent-profile-update':
      case 'local-agent-profile-remove':
      case 'local-agent-logout': {
        const view = data.getKv('localAgents', { detected: [], profiles: [], custom: [] })
        const detected = Array.isArray(view.detected) ? [...view.detected] : []
        const profiles = Array.isArray(view.profiles) ? [...view.profiles] : []
        const custom = Array.isArray(view.custom) ? [...view.custom] : []
        if (endpoint === 'local-agent-remove' && body.id) {
          const at = custom.findIndex((x) => x.id === body.id)
          if (at !== -1) custom.splice(at, 1)
          else {
            const before = profiles.length
            view.profiles = profiles.filter((x) => x.id !== body.id && x.route !== body.id)
            if (view.profiles.length === before) throw Object.assign(new Error('Unknown agent'), { code: 'bot/invalid' })
          }
        } else if (endpoint === 'local-agent-profile-remove' && body.route) {
          view.profiles = profiles.filter((x) => x.route !== body.route)
        } else if (endpoint === 'local-agent-logout' && body.route) {
          view.profiles = profiles.map((x) => x.route === body.route ? { ...x, signedIn: false } : x)
        } else if (endpoint === 'local-agent-add') {
          const name = String(body?.name ?? '').trim().slice(0, 40)
          const command = String(body?.command ?? '').trim()
          const args = (Array.isArray(body?.args) ? body.args : String(body?.args ?? '').split(' ')).map((a) => String(a).trim()).filter(Boolean)
          if (name === '') throw Object.assign(new Error('Name is required'), { code: 'bot/invalid' })
          if (command === '' || (/\s/.test(command) || !(command.startsWith('/') || command.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(command) || /^[\w.-]+$/.test(command)))) throw Object.assign(new Error('Command must be a program name, an absolute path, or a ~/path'), { code: 'bot/invalid' })
          if (args.some((a) => a.includes('\0') || /[\r\n]/.test(a))) throw Object.assign(new Error('Arguments must not contain newlines'), { code: 'bot/invalid' })
          const id = `agent-${Date.now().toString(36)}`
          custom.push({ id, name, command, args })
        } else if (endpoint === 'local-agent-update' && body?.id) {
          const entry = custom.find((x) => x.id === body.id)
          if (entry === undefined) throw Object.assign(new Error('Unknown agent'), { code: 'bot/invalid' })
          if (body.name !== undefined) entry.name = String(body.name).trim().slice(0, 40)
          if (body.command !== undefined) entry.command = String(body.command).trim()
          if (body.args !== undefined) entry.args = (Array.isArray(body.args) ? body.args : String(body.args).split(' ')).map((a) => String(a).trim()).filter(Boolean)
        } else if (endpoint.includes('profile-add')) {
          const entry = { route: body.route ?? body.id ?? 'local', ...(body.id ? { id: body.id } : {}), name: body.name ?? body.route ?? 'Local agent', signedIn: false }
          view.profiles = [...profiles, entry]
        } else if (endpoint.includes('profile-update')) {
          const id = body.id ?? body.route
          view.profiles = profiles.map((x) => (x.id === id || x.route === id ? { ...x, ...body } : x))
        }
        view.detected = detected
        view.profiles = view.profiles ?? profiles
        view.custom = custom
        data.setKv('localAgents', view)
        bumpRoster()
        if (endpoint === 'local-agent-add') {
          const last = custom[custom.length - 1]
          return { ...last, route: `local-acp-${last.id}` }
        }
        return view
      }
      case 'local-agent-login-begin': {
        const route = typeof body.route === 'string' ? body.route : ''
        const login = { route, state: 'waiting', stage: 'waiting', url: null, expiresAt: Date.now() + 10 * 60 * 1000, challengeId: `login-${route}-${Date.now()}` }
        const map = data.getKv('localAgentLogins', {})
        map[route] = login
        data.setKv('localAgentLogins', map)
        return login
      }
      case 'local-agent-login-status': {
        const route = typeof body.route === 'string' ? body.route : ''
        const map = data.getKv('localAgentLogins', {})
        return map[route] ?? { route, state: 'idle', stage: 'idle' }
      }
      case 'local-agent-login-submit':
      case 'local-agent-login-cancel': {
        const route = typeof body.route === 'string' ? body.route : ''
        const map = data.getKv('localAgentLogins', {})
        map[route] = endpoint === 'local-agent-login-submit' ? { route, state: 'done', stage: 'done' } : { route, state: 'cancelled', stage: 'cancelled' }
        data.setKv('localAgentLogins', map)
        bumpRoster()
        return map[route]
      }
      case 'local-agent-quota': return { status: 'error', fetchedAt: null, groups: [], unsupportedReason: 'fx-bot has no local-agent quota source', error: 'unsupported' }
      case 'local-agent-quotas': return { quotas: {} }
      case 'deepseek-services': {
        const prefs = data.getKv('deepseekServices', null) ?? { ocr: false, tts: 'system', voice: 'stella' }
        const hasKey = (typeof process.env.DEEPSEEK_API_KEY === 'string' && process.env.DEEPSEEK_API_KEY.trim() !== '') || (typeof process.env.OPENAI_API_KEY === 'string' && process.env.OPENAI_API_KEY.trim() !== '')
        return {
          key: { configured: hasKey },
          ocr: { enabled: prefs.ocr === true, supported: true, configured: hasKey, reason: hasKey ? null : 'Add a DeepSeek API key in Models providers to use image and document reading.' },
          tts: { enabled: prefs.tts === 'deepseek', supported: true, configured: hasKey, voices: ['stella'], reason: hasKey ? null : 'Add a DeepSeek API key in Models providers to use DeepSeek voices.' },
          speech: { enabled: false, registered: false, configured: hasKey, ready: false, reason: 'Dictation is not registered in fx-bot.' },
          asr: { enabled: false, registered: false, configured: hasKey, ready: false, reason: 'Dictation is not registered in fx-bot.' },
          preferences: prefs,
        }
      }
      case 'deepseek-services-config':
      case 'deepseek-synthesize': {
        if (endpoint === 'deepseek-synthesize') return { audio: null, configured: false, reason: 'Speech synthesis needs a DeepSeek API key and is not wired in fx-bot yet.' }
        const prefs = { ocr: false, tts: 'system', voice: 'stella', ...(data.getKv('deepseekServices', {}) ?? {}) }
        for (const k of ['ocr','tts','voice']) if (Object.hasOwn(body, k)) prefs[k] = body[k]
        data.setKv('deepseekServices', prefs)
        bumpRoster()
        return prefs
      }
      case 'phone-set': {
        const cur = phoneState(data)
        const next = { ...cur }
        for (const [k, v] of Object.entries(body ?? {})) {
          if (k === 'tailscale' && v && typeof v === 'object') next.tailscale = { ...cur.tailscale, ...v }
          else if (k === 'ssh' && v && typeof v === 'object') next.ssh = { ...cur.ssh, ...v }
          else next[k] = v
        }
        next.status = next.on ? 'on' : 'off'
        data.setKv('phone', next)
        bumpRoster()
        return next
      }
      case 'phone-pair': {
        const uri = `fx-bot://pair/${randomBytes(9).toString('hex')}`
        const next = { ...phoneState(data), pairing: { uri, code: randomBytes(3).toString('hex').toUpperCase(), expiresAt: Date.now() + 10 * 60 * 1000 } }
        data.setKv('phone', next); bumpRoster(); return next
      }
      case 'phone-pair-cancel': {
        const next = { ...phoneState(data), pairing: null }
        data.setKv('phone', next); bumpRoster(); return next
      }
      case 'phone-remove': {
        const id = body.id ?? body.phoneId ?? null
        const cur = phoneState(data)
        const phones = id ? cur.phones.filter((p) => p.id !== id) : []
        const next = { ...cur, phones }; data.setKv('phone', next); bumpRoster(); return next
      }
      case 'phone-probe':
      case 'phone-test':
        return { ok: false, latencyMs: null, error: 'fx-bot has no phone relay to test yet' }
      case 'api-set': {
        const cur = apiState(data)
        const next = { ...cur, ...body }
        if (body.enabled !== undefined) next.status = body.enabled ? 'on' : 'off'
        if (body.host || body.port) next.lanExposed = Boolean(body.host && body.host !== '127.0.0.1' && body.host !== 'localhost')
        const { tokens, ...rest } = next
        data.setKv('api', rest)
        bumpRoster()
        return apiState(data)
      }
      case 'api-token-create': {
        const name = typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim() : 'Token'
        const plain = `fx_${randomBytes(24).toString('hex')}`
        const keyId = randomBytes(8).toString('hex')
        const prefix = plain.slice(0, 10)
        const hash = createHash('sha256').update(plain).digest('hex')
        const strings = (v) => Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
        const meta = data.createApiToken({
          keyId, name, prefix, hash,
          scopes: strings(body.scopes), targetScope: typeof body.targetScope === 'string' ? body.targetScope : 'selected',
          botIds: strings(body.botIds), roomIds: strings(body.roomIds), privateBotIds: strings(body.privateBotIds),
          paused: false, expiresAt: body.expiresAt ?? null, maxConcurrentRuns: body.maxConcurrentRuns ?? null, rateLimitPerMin: body.rateLimitPerMin ?? null, lastUsedAt: null, createdAt: Date.now(),
        })
        data.addApiAudit({ tokenName: name, time: Date.now(), durationMs: 0, detail: 'created' })
        bumpRoster()
        return { token: plain, meta: apiPublic(meta) }
      }
      case 'api-token-update': {
        const keyId = typeof body.keyId === 'string' ? body.keyId : (typeof body.id === 'string' ? body.id : '')
        if (!keyId) throw fail('bot/invalid', 'api token id must not be empty')
        const patch = { ...body }; delete patch.keyId; delete patch.id
        const meta = data.updateApiToken(keyId, patch)
        if (!meta) throw fail('bot/not-found', `no api token "${keyId}"`)
        bumpRoster()
        return apiPublic(meta)
      }
      case 'api-token-revoke': {
        const keyId = typeof body.keyId === 'string' ? body.keyId : (typeof body.id === 'string' ? body.id : '')
        if (!keyId) throw fail('bot/invalid', 'api token id must not be empty')
        const ok = data.revokeApiToken(keyId)
        bumpRoster()
        return ok
      }
      case 'api-audit': return data.apiAuditEntries()
      case 'api-audit-clear': { data.clearApiAudit(); bumpRoster(); return data.apiAuditEntries() }
      case 'computer-set-enabled': {
        const cur = computerState(data); const next = { ...cur, enabled: body.enabled === true }
        data.setKv('computer', next); bumpRoster(); return next
      }
      case 'computer-set-level': {
        const botId = botNameFrom(body.botId ?? body.bot ?? body.id)
        const level = typeof body.level === 'string' ? body.level : ''
        if (!['off','view','background','foreground','full'].includes(level)) throw fail('bot/invalid', 'computer level must be off, view, background, foreground or full')
        if (!botId || !data.getBot(botId)) throw fail('bot/not-found', `no such bot "${botId}"`)
        const cur = computerState(data); const bots = { ...(cur.bots ?? {}) }
        bots[botId] = { ...(bots[botId] ?? {}), level, apps: bots[botId]?.apps ?? {} }
        const next = { ...cur, bots }; data.setKv('computer', next); bumpRoster(); return next
      }
      case 'computer-revoke-app': {
        const botId = botNameFrom(body.botId ?? body.bot ?? body.id)
        if (!botId || !data.getBot(botId)) throw fail('bot/not-found', `no such bot "${botId}"`)
        const cur = computerState(data); const bots = { ...(cur.bots ?? {}) }
        const apps = { ...(bots[botId]?.apps ?? {}) }; delete apps[body.appKey]
        bots[botId] = { ...(bots[botId] ?? {}), apps }
        const next = { ...cur, bots }; data.setKv('computer', next); bumpRoster(); return next
      }
      case 'computer-provider-retry': return computerState(data)
      case 'computer-system-status': return { enabled: computerState(data).enabled === true, provider: { state: 'off', message: 'Computer control is not available in fx-bot.' }, macos: process.platform === 'darwin' }
      case 'computer-permission': return computerState(data)
      case 'computer-stop':
      case 'computer-takeover':
      case 'computer-handback': return computerState(data)
      case 'computer-allow-foreground': return computerState(data)
      case 'computer-app-answer':
      case 'computer-hold-answer': return true
      case 'computer-shot': return { image: null, unsupported: true }
      case 'computer-user-active': return { idleSeconds: body.idleSeconds ?? null }
      case 'computer-cursor-wait': return { cursor: null, next: null }
      case 'secret-set': {
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        if (!name) throw fail('bot/invalid', 'secret name must not be empty')
        const list = kvSecrets(data).filter((x) => x.name !== name)
        list.push({ name, value: typeof body.value === 'string' ? body.value : '', scope: body.scope ?? 'bot', purpose: body.purpose ?? '', botId: body.botId ?? null, roomId: body.roomId ?? null })
        data.setKv('secrets', list); bumpRoster(); return list
      }
      case 'secret-update': {
        const name = typeof body.name === 'string' ? body.name : ''
        const list = kvSecrets(data).map((x) => x.name === name ? { ...x, scope: body.scope ?? x.scope, purpose: body.purpose ?? x.purpose } : x)
        data.setKv('secrets', list); bumpRoster(); return list
      }
      case 'secret-delete': {
        const name = typeof body.name === 'string' ? body.name : ''
        const list = kvSecrets(data).filter((x) => x.name !== name)
        data.setKv('secrets', list); bumpRoster(); return list
      }
      case 'secret-allow':
      case 'secret-cancel': return true
      case 'secret-unlock':
      case 'secret-encrypt':
      case 'secret-decrypt': {
        const mode = endpoint === 'secret-encrypt' ? 'encrypted' : endpoint === 'secret-decrypt' ? 'plaintext' : (data.getKv('secretStore', {}).mode ?? 'plaintext')
        data.setKv('secretStore', { mode, locked: false })
        bumpRoster(); return { mode, locked: false }
      }
      case 'secret-refresh-external': return kvSecrets(data)
      case 'connector-connect':
      case 'connector-disconnect':
      case 'connector-retry':
      case 'connector-sign-in-code':
      case 'connector-cancel':
      case 'connector-client':
      case 'connector-set':
      case 'connector-add':
      case 'connector-remove':
      case 'connector-import':
      case 'connector-request-cancel': {
        const list = data.getKv('connectors', [])
        const arr = Array.isArray(list) ? [...list] : []
        const id = typeof body.id === 'string' ? body.id : null
        if (endpoint === 'connector-add' && body && typeof body === 'object') arr.push({ ...body, id: id ?? `connector-${Date.now()}` })
        else if (endpoint === 'connector-remove' && id) arr.splice(0, arr.length, ...arr.filter((c) => c.id !== id))
        else if (endpoint === 'connector-disconnect' && id) arr.forEach((c) => { if (c.id === id) c.connected = false })
        else if (endpoint === 'connector-connect' && id) arr.forEach((c) => { if (c.id === id) { c.connected = true; c.status = 'connected' } })
        data.setKv('connectors', arr)
        bumpRoster(); return true
      }
      case 'connector-import-scan': return { items: [] }
      case 'mail-account-add':
      case 'mail-account-remove':
      case 'mail-rule-set':
      case 'mail-send-answer':
      case 'mail-sign-in-code': return true
      case 'cloud-auth-status': return { available: false, signedIn: false, provider: body.provider ?? null }
      case 'cloud-auth-start':
      case 'cloud-auth-complete':
      case 'cloud-auth-cancel':
      case 'cloud-auth-signout': return { available: false, signedIn: false }
      case 'chatgpt': return { available: false, signedIn: false }
      case 'chatgpt-sign-in':
      case 'chatgpt-cancel':
      case 'chatgpt-sign-out':
      case 'chatgpt-models': return { available: false, signedIn: false, models: [] }
      case 'efforts': return { efforts: [], available: false }
      case 'provider-key': {
        const provider = typeof body.provider === 'string' ? body.provider : ''
        const creds = data.getKv('engineCredentials', {})
        if (provider) creds[provider] = typeof body.value === 'string' ? body.value : ''
        data.setKv('engineCredentials', creds); bumpRoster(); return true
      }
      case 'provider-add':
      case 'provider-save': return true
      case 'provider-remove': return true
      case 'provider-models': return { models: modelList(data, settings) }
      case 'provider-test': return { ok: false, error: 'provider test is not wired in fx-bot yet' }
      case 'provider-detail': return { available: false }
      case 'im-add':
      case 'im-update':
      case 'im-remove':
      case 'im-pair':
      case 'im-unpair':
      case 'im-chat':
      case 'im-retry': {
        const list = data.getKv('im', [])
        const arr = Array.isArray(list) ? [...list] : []
        if (endpoint === 'im-remove' && body.id) data.setKv('im', arr.filter((c) => c.id !== body.id))
        else if (endpoint === 'im-add') { arr.push({ ...body, id: body.id ?? `im-${Date.now()}` }); data.setKv('im', arr) }
        else if (endpoint === 'im-update') { const next = arr.map((c) => c.id === body.id ? { ...c, ...body } : c); data.setKv('im', next) }
        bumpRoster(); return true
      }
      case 'im-login-start': {
        const loginId = `im-${randomBytes(6).toString('hex')}`
        return { loginId, qr: `fx-bot-im-login-${loginId}`, status: 'waiting' }
      }
      case 'im-login-wait': return { status: 'waiting' }
      case 'plugins-list': {
        const view = data.getKv('plugins', null) ?? { plugins: [], catalog: { errors: [], offline: false }, slots: {}, sources: [], managerAvailable: true }
        return { view, plugins: view.plugins ?? [], ...(view && typeof view === 'object' ? view : {}) }
      }
      case 'plugins-catalog-refresh': {
        const view = data.getKv('plugins', null) ?? { plugins: [], catalog: { errors: [], offline: false }, slots: {}, sources: [], managerAvailable: true }
        return { view, plugins: view.plugins ?? [] }
      }
      case 'plugins-install':
      case 'plugins-toggle':
      case 'plugins-remove':
      case 'plugins-update':
      case 'plugins-consent':
      case 'plugins-slot-set':
      case 'plugins-bot-toggle':
      case 'plugins-custom-save':
      case 'plugins-source-save':
      case 'plugins-source-remove':
      case 'plugins-retry': {
        const view = data.getKv('plugins', null) ?? { plugins: [], catalog: { errors: [], offline: false }, slots: {}, sources: [], managerAvailable: true }
        const plugins = Array.isArray(view.plugins) ? [...view.plugins] : []
        const id = body.id ?? body.name ?? null
        if (endpoint === 'plugins-install' && body.spec) plugins.push({ id: String(body.spec), name: String(body.spec), installed: true, enabled: body.enabled !== false, slot: null })
        if (endpoint === 'plugins-remove' && id) view.plugins = plugins.filter((pl) => pl.id !== id && pl.name !== id)
        else view.plugins = plugins
        if (endpoint === 'plugins-toggle' && id && body.enabled !== undefined) view.plugins = view.plugins.map((pl) => pl.id === id || pl.name === id ? { ...pl, enabled: Boolean(body.enabled) } : pl)
        if (endpoint === 'plugins-slot-set' && body.slot && id) { view.slots = { ...(view.slots ?? {}), [body.slot]: { active: id } }; view.plugins = view.plugins.map((pl) => ({ ...pl, slot: pl.id === id ? body.slot : (pl.slot === body.slot ? null : pl.slot) })) }
        if (endpoint === 'plugins-source-remove' && id) view.sources = (view.sources ?? []).filter((src) => src.id !== id)
        if (endpoint === 'plugins-source-save' && body && typeof body === 'object') view.sources = [...(view.sources ?? []), body]
        data.setKv('plugins', view); bumpRoster()
        return { view, plugins: view.plugins }
      }
      case 'diagnostics': {
        const entries = [...diagnosticsEntries(data)]
        const markdown = entries.length ? entries.map((e) => `- [${e.source ?? 'host'}] ${e.text ?? e.code ?? ''}`).join('\n') : ''
        return { markdown, issuesUrl: null, entries, total: entries.length }
      }
      case 'diagnostics-log': {
        const entries = diagnosticsEntries(data)
        return entries.map((e) => `[${e.source ?? 'host'}] ${e.text ?? e.code ?? ''}`).join('\n')
      }
      case 'diagnostics-clear': { data.setKv('diagnosticsLog', []); bumpRoster(); return true }
      case 'telemetry-status': {
        const t = data.getKv('telemetry', null) ?? { usage: false, errors: false, noticeAccepted: false, anonId: randomBytes(8).toString('hex'), anonMonth: new Date().toISOString().slice(0, 7), recentSent: [] }
        return { ...t, envDisabled: false, envReason: null, privacyUrl: 'https://www.deepseek.com/', recentSent: t.recentSent ?? [] }
      }
      case 'telemetry-update': {
        const cur = data.getKv('telemetry', null) ?? { usage: false, errors: false, noticeAccepted: false, anonId: randomBytes(8).toString('hex'), anonMonth: new Date().toISOString().slice(0, 7), recentSent: [] }
        const next = { ...cur, ...body }
        data.setKv('telemetry', next); bumpRoster()
        return { ...next, envDisabled: false, recentSent: next.recentSent ?? [] }
      }
      case 'telemetry-reset-id': {
        const cur = data.getKv('telemetry', null) ?? { usage: false, errors: false, noticeAccepted: false, recentSent: [] }
        const next = { ...cur, anonId: randomBytes(8).toString('hex') }
        data.setKv('telemetry', next); bumpRoster(); return { ...next, envDisabled: false, recentSent: next.recentSent ?? [] }
      }
      case 'telemetry-clear-log': {
        const cur = data.getKv('telemetry', null) ?? {}
        const next = { ...cur, recentSent: [] }
        data.setKv('telemetry', next); bumpRoster(); return { ...next, envDisabled: false, recentSent: [] }
      }
      case 'telemetry-client-error': {
        try { pushDiag(data, { source: 'browser', code: 'client-error', text: typeof body?.message === 'string' ? body.message : JSON.stringify(body).slice(0, 1000), status: 'error', time: Date.now(), level: 'error' }) } catch {}
        return true
      }
      case 'repo-stars': return null
      case 'update-check': {
        const ver = settingsView({ workDir: workspaceDir })
        return { current: ver.appVersion ?? '0.0.1', latest: ver.appVersion ?? '0.0.1', available: false, checkedAt: Date.now(), enabled: false, source: 'fx-bot', phase: 'idle', installed: false, error: null, notesUrl: null, repoUrl: null }
      }
      case 'update-install':
      case 'dsh-update-install': return { installed: false, error: 'updates are not installed from the web window in fx-bot yet' }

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
    stageBytes,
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
      for (const [group, turn] of [...turns.entries()]) forgetRunningTurn(group, turn.bots.map((entry) => entry.botId), turn.turnId)
      turns.clear()
      // Closing the window process denies every waiter, so no turn hangs
      // forever on a dead process. The pending rows stay in the store, so
      // the next start shows them again; a turn in this process ends.
      if (approvals) approvals.close()
    },
  }
}
