// The local HTTP server for the bot team: one small JSON API, one SSE reply
// stream and three static files. It reads and writes the same SQLite data as
// the REPL, through src/data.js, so both share bots, groups, messages and notes.
// Node built-ins only, no dependency and no build step.

import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { newTurnId } from './context.js'
import { createApprovals, approvalCard } from './approvals.js'
import { buildTurnMap, createCompat } from './dscompat.js'
import { defaultInstructions } from './data.js'
import { replyTargets } from './reply.js'
import { resolvedModel } from './team.js'
import { resolveWebHost, startupLines, WebHostError } from './webhost.js'
import { settingsView } from './settings-view.js'

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url))
const DIST_DIR = fileURLToPath(new URL('../web/dist/', import.meta.url))
const MAX_TEXT_BYTES = 8 * 1024
const MAX_BODY_BYTES = 16 * 1024
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024
const DEFAULT_LIMIT = 60
const MAX_LIMIT = 200

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(text)
}

function fail(res, status, message) {
  sendJson(res, status, { error: message })
}

function httpError(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw httpError(413, 'the request body is too big')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') return {}
  try {
    const value = JSON.parse(raw)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('not an object')
    }
    return value
  } catch {
    throw httpError(400, 'the body must be a JSON object')
  }
}

function checkGroupRow(data, name) {
  if (typeof name !== 'string' || name.trim() === '') throw httpError(400, 'group must not be empty')
  const group = data.getGroup(name)
  if (!group) throw httpError(404, `no such group "${name}"`)
  return group
}

function memberNames(data, group) {
  return data.listMembers(group).map((row) => row.bot)
}

function plainBot(bot) {
  return {
    name: bot.name,
    model: bot.model,
    modelSource: modelSource(bot),
    instructions: bot.instructions,
  }
}

function plainGroup(data, group) {
  return {
    name: group.name,
    adminBot: group.adminBot,
    replyMode: group.replyMode,
    members: memberNames(data, group.name),
  }
}

function storeHttp(error) {
  if (error?.status) return error
  const message = error?.message ?? 'the request failed'
  if (/no such (bot|group)/.test(message)) return httpError(404, message)
  if (/already exists/.test(message) || /already named/.test(message)) return httpError(409, message)
  return httpError(400, message)
}

function cleanName(value, what) {
  if (typeof value !== 'string' || value.trim() === '') throw httpError(400, `${what} must not be empty`)
  return value.trim()
}

function cleanBotList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') throw httpError(400, 'members must be bot names')
    out.push(item.trim())
  }
  return out
}

function modelSource(bot) {
  return bot.model === null ? 'FX_MODEL' : 'own'
}

function botCheck(data, name) {
  const bot = data.getBot(name)
  if (!bot) throw httpError(404, `no such bot "${name}"`)
  return bot
}

/** The sidebar and header data: bots, groups, members, modes and unread. */
export function buildState(data, seen = new Map(), turns = {}) {
  const bots = data.listBots().map((bot) => ({
    name: bot.name,
    model: resolvedModel(bot),
    modelSource: modelSource(bot),
  }))
  const turnMap = buildTurnMap(data, turns)
  const groups = data.listGroups().map((group) => {
    const members = data.listMembers(group.name).map((row) => ({ name: row.bot, admin: row.bot === group.adminBot }))
    return {
      name: group.name,
      adminBot: group.adminBot,
      replyMode: group.replyMode,
      members,
      unread: data.unreadCount(group.name, seen.get(group.name) ?? 0),
    }
  })
  return { bots, groups, turns: turnMap }
}

/**
 * One page of a group log, oldest first, with the tool calls in time order.
 * A user row is stored once per bot (`you:<bot>`), so equal rows of one turn
 * show once, as `you`.
 */
export function buildLog(data, group, { before = null, limit = DEFAULT_LIMIT } = {}) {
  const groupRow = checkGroupRow(data, group)
  const asked = Math.min(Math.max(Math.trunc(Number(limit)) || DEFAULT_LIMIT, 1), MAX_LIMIT)
  const rows = data.messageRows(groupRow.name, { before, limit: asked + 1 })
  const hasMore = rows.length > asked
  const page = hasMore ? rows.slice(1) : rows

  const entries = []
  const seenUser = new Set()
  for (const row of page) {
    const isUser = row.author.startsWith('you:')
    if (isUser) {
      const key = `${row.turnId ?? row.id}`
      if (seenUser.has(key)) continue
      seenUser.add(key)
    }
    entries.push({
      id: `m${row.id}`,
      seq: row.id,
      kind: 'message',
      author: isUser ? 'you' : row.author,
      text: row.text,
      turnId: row.turnId,
      at: row.createdAt,
    })
  }

  if (page.length > 0) {
    const from = page[0].createdAt
    for (const call of data.toolCallsSince(groupRow.name, from)) {
      entries.push({
        id: `t${call.id}`,
        seq: call.id,
        kind: 'tool',
        author: call.bot,
        name: call.name,
        args: call.args,
        ok: call.ok,
        result: call.result ?? null,
        turnId: call.turnId,
        at: call.createdAt,
      })
    }
  }

  // One millisecond can hold a user row, a tool call and its reply. In that
  // case a user row goes first and a tool call goes before the bot reply, so
  // the reply keeps its calls under it.
  entries.sort((a, b) => {
    if (a.at !== b.at) return a.at < b.at ? -1 : 1
    if (a.turnId && a.turnId === b.turnId && a.kind !== b.kind) {
      const aFirst = a.kind === 'tool' ? b.author !== 'you' : a.author === 'you'
      return aFirst ? -1 : 1
    }
    return a.seq - b.seq
  })

  return {
    group: groupRow.name,
    adminBot: groupRow.adminBot,
    replyMode: groupRow.replyMode,
    members: memberNames(data, groupRow.name),
    hasMore,
    messages: entries,
  }
}

/** One bot for the right panel: model, instructions, groups and notes. */
export function buildBot(data, name) {
  const bot = botCheck(data, name)
  const groups = data.groupsForBot(bot.name)
  const notes = data.searchMemories({ bot: bot.name, group: null, limit: 20 })
  const shared = []
  for (const group of groups) {
    for (const note of data.searchMemories({ bot: bot.name, group, limit: 10 })) {
      if (note.group !== null && !notes.some((own) => own.id === note.id) && !shared.some((own) => own.id === note.id)) {
        shared.push(note)
      }
    }
  }
  const all = [...notes, ...shared]
    .sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? 1 : -1))
    .slice(0, 20)
  return {
    name: bot.name,
    model: resolvedModel(bot),
    modelSource: modelSource(bot),
    instructions: bot.instructions,
    groups,
    notes: all.map((note) => ({
      id: note.id,
      text: note.text,
      group: note.group,
      tags: note.tags,
      createdAt: note.createdAt,
    })),
  }
}

/**
 * A file from the built vendored window. A path without an extension falls back
 * to the app's index, so a deep link still opens the window.
 */
async function serveDist(res, pathname, distDir = true) {
  const dir = distDir === true ? DIST_DIR : distDir
  if (typeof dir !== 'string' || dir === '') return false
  const relative = normalize(pathname).replace(/^([/\\])+/, '')
  if (relative.startsWith('..')) return false
  const file = join(dir, relative === '' ? 'index.html' : relative)
  try {
    const body = await readFile(file)
    res.writeHead(200, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'cache-control': extname(file) === '.html' ? 'no-store' : 'public, max-age=3600',
    })
    res.end(body)
    return true
  } catch {
    return false
  }
}

async function serveFile(res, name) {
  let body
  try {
    body = await readFile(join(PUBLIC_DIR, name))
  } catch {
    return fail(res, 404, `no such file "${name}"`)
  }
  res.writeHead(200, {
    'content-type': TYPES[name.slice(name.lastIndexOf('.'))] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function sseHead(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write('retry: 3000\n\n')
}

function sseEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function decodePart(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw httpError(400, 'the name in the path is not valid')
  }
}

async function postMessage(app, res, groupName, req) {
  const group = checkGroupRow(app.data, groupName)
  const body = await readJson(req)
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (text === '') throw httpError(400, 'text must be a non-empty string')
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw httpError(400, `text is over ${MAX_TEXT_BYTES} bytes`)
  }

  const members = memberNames(app.data, group.name)
  let targets
  if (body.bot === undefined || body.bot === null || body.bot === '') {
    targets = replyTargets({ adminBot: group.adminBot, replyMode: group.replyMode, members })
  } else {
    if (typeof body.bot !== 'string') throw httpError(400, 'bot must be a string')
    if (!app.data.getBot(body.bot)) throw httpError(404, `no such bot "${body.bot}"`)
    targets = [body.bot]
  }
  if (targets.length === 0) throw httpError(400, `group "${group.name}" has no members`)

  sseHead(res)
  // The plain page runs through the compat layer, so its turn progress and
  // reply stream are the same records the window reads: one `status` event
  // per change, the `turns` map as it stands for this group, then the same
  // `reply`/`done` events it always got (additive only).
  if (app.compat) {
    // The stream ends from the turn's own completion, exactly once,
    // however it ended: unanswered bots get their skipped reply, one
    // final `status` (so a failed turn leaves its plain line), then done
    // with the real turn id.
    await new Promise((resolve) => {
      let turnId = null
      let finished = false
      const finish = ({ turn, bots: unanswered }) => {
        if (finished) return
        finished = true
        offTurns()
        for (const bot of unanswered) sseEvent(res, 'reply', { bot, text: '', skipped: true })
        if (turn) sseEvent(res, 'status', { group: group.name, turnId: turn.turnId, mode: turn.mode, next: turn.next, bots: turn.bots })
        else if (turnId) sseEvent(res, 'status', { group: group.name, turnId, mode: group.replyMode, next: [], bots: [] })
        sseEvent(res, 'done', { group: group.name, turnId: turn?.turnId ?? turnId ?? newTurnId(), bots: targets })
        res.end()
        resolve()
      }
      const offTurns = app.compat.subscribeTurns((map) => {
        const turn = map[group.name]
        if (!turn) return
        if (turnId === null) turnId = turn.turnId
        if (turn.turnId !== turnId) return
        sseEvent(res, 'status', { group: group.name, turnId: turn.turnId, mode: turn.mode, next: turn.next, bots: turn.bots })
      })
      try {
        turnId = app.compat.startSimpleTurn({
          group: group.name,
          bots: targets,
          text,
          onReply: (reply) => {
            sseEvent(res, 'reply', { bot: reply.bot, text: reply.text, ...(reply.error ? { error: reply.error } : {}) })
          },
          onComplete: finish,
        })
      } catch (error) {
        sseEvent(res, 'error', { error: error?.message ?? String(error) })
        finish({ turn: null, bots: targets })
      }
      // The record was created before the subscription's turn id was
      // known, so its first status may have been filtered out above;
      // send the record as it stands now, once.
      if (!finished && turnId !== null) {
        const first = app.compat.turnProgress()[group.name]
        if (first && first.turnId === turnId) {
          sseEvent(res, 'status', { group: group.name, turnId: first.turnId, mode: first.mode, next: first.next, bots: first.bots })
        }
      }
    }).catch(() => {})
    return
  }

  const turnId = newTurnId()
  let sent = 0
  // The same user row per bot as a REPL turn, so :history shows it for each.
  for (const bot of targets) app.data.appendMessage(group.name, `you:${bot}`, text, turnId)
  try {
    for await (const reply of app.run({ group: group.name, bots: targets, message: text, turnId })) {
      sent += 1
      sseEvent(res, 'reply', { bot: reply.bot, text: reply.text, ...(reply.error ? { error: reply.error } : {}) })
    }
  } catch (error) {
    sseEvent(res, 'error', { error: error?.message ?? String(error) })
  }
  // A run that stops early still ends the stream, so the page leaves its wait state.
  for (let i = sent; i < targets.length; i += 1) sseEvent(res, 'reply', { bot: targets[i], text: '', skipped: true })
  sseEvent(res, 'done', { group: group.name, turnId, bots: targets })
  res.end()
}

async function route(app, req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const parts = url.pathname.split('/').filter(Boolean)

  // The vendored window's channel.
  // POST /api/bot/upload: one raw binary attachment. The composer sends the
  // bytes as the whole body with X-Upload-Kind / X-File-Name / X-Media-Type
  // headers, and reads { ok:true, value:{ id, ... } }. Bytes go through the
  // same uploads path and limits as stage-file/stage-image.
  if (url.pathname === '/api/bot/upload' && req.method === 'POST') {
    if (!app.compat || typeof app.compat.stageBytes !== 'function') {
      return sendJson(res, 404, { ok: false, error: { code: 'bot/upload-unavailable', message: 'uploads are not on' } })
    }
    const chunks = []
    let size = 0
    let tooBig = false
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_UPLOAD_BYTES) { tooBig = true; }
      else chunks.push(chunk)
    }
    if (tooBig) {
      return sendJson(res, 200, { ok: false, error: { code: 'bot/refused', message: `file is too large (max ${MAX_UPLOAD_BYTES} bytes)` } })
    }
    const bytes = Buffer.concat(chunks)
    const kind = (req.headers['x-upload-kind'] ?? '').toString()
    const isImage = kind === 'image'
    let name = ''
    const rawName = req.headers['x-file-name']
    if (typeof rawName === 'string' && rawName !== '') {
      try { name = decodeURIComponent(rawName) } catch { name = rawName }
    }
    const mediaType = (req.headers['x-media-type'] ?? '').toString().split(';')[0].trim()
    try {
      const value = app.compat.stageBytes({ bytes, name, mediaType, isImage })
      return sendJson(res, 200, { ok: true, value })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'bot/error'
      return sendJson(res, 200, { ok: false, error: { code, message: error?.message ?? 'the upload failed' } })
    }
  }
  if (url.pathname === '/api/bot' && req.method === 'POST') {
    if (!app.compat) return fail(res, 404, 'the bot channel is not on')
    const body = await readJson(req)
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint : ''
    if (endpoint === '') return fail(res, 400, 'endpoint must be a non-empty string')
    try {
      const value = await app.compat.rpc(endpoint, body.payload)
      return sendJson(res, 200, { ok: true, value: value ?? null })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'bot/error'
      return sendJson(res, 200, { ok: false, error: { code, message: error?.message ?? 'the request failed' } })
    }
  }
  // The vendored window asks for extra interface plugins; fx-bot serves none.
  if (url.pathname === '/api/ui-plugins/manifest' && req.method === 'GET') {
    return sendJson(res, 200, { plugins: [] })
  }
  if (url.pathname === '/api/bot/feed' && req.method === 'GET') {
    if (!app.compat) return fail(res, 404, 'the bot channel is not on')
    const stop = app.compat.openFeed(res)
    req.once('close', stop)
    return
  }
  if (url.pathname === '/api/bot/session' && req.method === 'GET') {
    if (!app.compat) return fail(res, 404, 'the bot channel is not on')
    const stop = app.compat.openSession(res, url.searchParams.get('id') ?? '')
    if (stop === null) return fail(res, 404, 'no such session')
    req.once('close', stop)
    return
  }

  if (req.method === 'GET' && (url.pathname === '/simple' || url.pathname === '/simple/')) {
    return serveFile(res, 'index.html')
  }
  if (req.method === 'GET' && parts.length === 1 && (parts[0] === 'app.css' || parts[0] === 'app.js')) {
    return serveFile(res, parts[0])
  }
  if (parts[0] !== 'api') {
    if (req.method === 'GET' && app.distDir !== false && (await serveDist(res, url.pathname, app.distDir))) return
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return serveFile(res, 'index.html')
    }
    return fail(res, 404, `no route for ${url.pathname}`)
  }

  if (req.method === 'GET' && parts.length === 2 && parts[1] === 'state') {
    return sendJson(res, 200, buildState(app.data, app.seen, app.compat?.turnProgress?.() ?? {}))
  }

  if (parts[1] === 'bots' && parts.length === 2 && req.method === 'POST') {
    const body = await readJson(req)
    const name = cleanName(body.name, 'bot name')
    const given = typeof body.instructions === 'string' && body.instructions.trim() !== ''
      ? body.instructions
      : defaultInstructions(name)
    try {
      const bot = app.data.createBot({ name, instructions: given, model: body.model ?? null })
      return sendJson(res, 200, { ok: true, bot: plainBot(bot) })
    } catch (error) {
      throw storeHttp(error)
    }
  }

  if (parts[1] === 'bots' && parts.length === 3) {
    const name = decodePart(parts[2])
    if (req.method === 'GET') {
      return sendJson(res, 200, buildBot(app.data, name))
    }
    if (req.method === 'POST') {
      const bot = botCheck(app.data, name)
      const body = await readJson(req)
      const changes = {}
      if (body.name !== undefined) changes.name = cleanName(body.name, 'bot name')
      if (body.instructions !== undefined) changes.instructions = body.instructions
      if (Object.hasOwn(body, 'model')) changes.model = body.model === '' ? null : body.model
      try {
        const updated = app.data.updateBot(bot.name, changes)
        return sendJson(res, 200, { ok: true, bot: plainBot(updated) })
      } catch (error) {
        throw storeHttp(error)
      }
    }
  }

  if (parts[1] === 'groups' && parts.length === 2 && req.method === 'POST') {
    const body = await readJson(req)
    const name = cleanName(body.name, 'group name')
    const members = cleanBotList(body.members)
    const adminBot = cleanName(body.adminBot || body.admin || members[0], 'group admin')
    try {
      const group = app.data.createGroup({ name, adminBot, replyMode: body.replyMode ?? 'admin' })
      for (const bot of members) {
        if (bot !== adminBot) app.data.addMember(group.name, bot)
      }
      return sendJson(res, 200, { ok: true, group: plainGroup(app.data, group) })
    } catch (error) {
      throw storeHttp(error)
    }
  }

  if (parts[1] === 'groups' && parts.length === 3 && req.method === 'POST') {
    const group = checkGroupRow(app.data, decodePart(parts[2]))
    const body = await readJson(req)
    const changes = {}
    if (body.name !== undefined) changes.name = cleanName(body.name, 'group name')
    if (body.adminBot !== undefined) changes.adminBot = cleanName(body.adminBot, 'group admin')
    if (body.admin !== undefined) changes.adminBot = cleanName(body.admin, 'group admin')
    if (body.add !== undefined) changes.add = cleanBotList(body.add)
    if (body.remove !== undefined) changes.remove = cleanBotList(body.remove)
    if (body.replyMode !== undefined) changes.replyMode = body.replyMode
    if (body.mode !== undefined) changes.replyMode = body.mode
    try {
      const updated = app.data.updateGroup(group.name, changes)
      return sendJson(res, 200, { ok: true, group: plainGroup(app.data, updated) })
    } catch (error) {
      throw storeHttp(error)
    }
  }

  if (parts[1] === 'groups' && parts.length === 4) {
    const groupName = decodePart(parts[2])
    const group = checkGroupRow(app.data, groupName)

    if (parts[3] === 'messages' && req.method === 'GET') {
      const before = url.searchParams.get('before')
      const limit = url.searchParams.get('limit')
      const log = buildLog(app.data, group.name, { before, limit })
      const last = log.messages.filter((entry) => entry.kind === 'message').at(-1)
      if (last) app.seen.set(group.name, Number(last.id.slice(1)))
      return sendJson(res, 200, log)
    }

    if (parts[3] === 'messages' && req.method === 'POST') {
      return postMessage(app, res, group.name, req)
    }

    if (parts[3] === 'mode' && req.method === 'POST') {
      const body = await readJson(req)
      if (body.mode !== 'admin' && body.mode !== 'all' && body.mode !== 'chain') {
        throw httpError(400, 'reply_mode must be "admin", "all" or "chain"')
      }
      const updated = app.data.setGroupReplyMode(group.name, body.mode)
      return sendJson(res, 200, {
        name: updated.name,
        adminBot: updated.adminBot,
        replyMode: updated.replyMode,
        members: memberNames(app.data, updated.name),
      })
    }
  }

  return fail(res, 404, `no route for ${req.method} ${url.pathname}`)
}

async function handle(app, req, res) {
  try {
    await route(app, req, res)
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500
    if (res.headersSent) {
      if (!res.writableEnded) {
        sseEvent(res, 'error', { error: error?.message ?? String(error) })
        sseEvent(res, 'done', {})
        res.end()
      }
      return
    }
    fail(res, status, error?.message ?? 'the request failed')
  }
}

/**
 * The app object: `handle(req, res)` is the request handler, `seen` holds one
 * read marker per group in memory. `run` is an async generator of bot replies.
 * `distDir` is the built-window folder: true (the default) is the real
 * `web/dist`, false is off, and a string is that folder (tests use a temp one).
 */
export function createApp({ data, run, seen = new Map(), compat = null, distDir = true }) {
  if (typeof run !== 'function') throw new Error('createApp needs a run function')
  const app = { data, run, seen, compat, distDir }
  app.handle = (req, res) => handle(app, req, res)
  return app
}

function startServer(app, port, host) {
  const server = createServer((req, res) => {
    app.handle(req, res).catch(() => {})
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve({ server, app, port: server.address().port }))
  })
}

function ensureDist() {
  if (existsSync(join(DIST_DIR, 'index.html'))) return
  if (process.env.FX_WEB_SKIP_BUILD === '1') return
  console.log('fx-bot web: building the interface (first run only)')
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/build-web.mjs', import.meta.url))], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      stdio: 'inherit',
    })
  } catch {
    console.warn('fx-bot web: the interface build failed; the plain page is still at /simple')
  }
}

async function main() {
  // The listen address first: --host, then FX_WEB_HOST, then loopback. A bad
  // value fails here with one clear line, before the build and the store.
  const { host } = resolveWebHost({ argv: process.argv.slice(2), env: process.env })
  ensureDist()
  const [{ data, approvals, getAgent, closeAgents, workDir }, { askTurn }] = await Promise.all([
    import('./agents.js'),
    import('./engine.js'),
  ])
  const run = (turn) => askTurn({ data, getAgent, ...turn })
  // A running-turn row from an earlier run belongs to a process that is
  // gone, so clear them all before any turn of this process starts.
  try { data.clearRunningTurns?.() } catch { /* an older store */ }
  // The window answers the ask: the turn waits on a click, and the feed pull
  // shows the card at once. `onChanged` is set by the compat layer below.
  approvals.setWait((approval) => approvals.waitForAnswer(approval))
  const askedPort = Number.parseInt(process.env.FX_WEB_PORT ?? '', 10)
  const listenPort = Number.isInteger(askedPort) && askedPort > 0 && askedPort < 65536 ? askedPort : 3000
  const compat = createCompat({ data, run, approvals, workspaceDir: workDir, settings: settingsView({ workDir, host, port: listenPort }) })
  const seen = new Map()

  // Start with the log already read, so unread counts mean "since this page opened".
  for (const group of data.listGroups()) {
    const rows = data.messageRows(group.name, { limit: 1 })
    if (rows.length > 0) seen.set(group.name, rows.at(-1).id)
  }

  const { server } = await startServer(createApp({ data, run, seen, compat }), listenPort, host)
  for (const line of startupLines({ address: server.address().address, host, port: server.address().port })) {
    console.log(line)
  }

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    compat.close()
    server.close()
    try {
      await closeAgents()
      data.close()
    } finally {
      process.exit(0)
    }
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  main().catch((error) => {
    // A bad --host or FX_WEB_HOST is a usage line, not a stack trace.
    if (error instanceof WebHostError) console.error(`Fatal: ${error.message}`)
    else console.error(`Fatal: ${error?.message ?? error}`)
    process.exit(1)
  })
}
