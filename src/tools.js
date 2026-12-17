import { appendFile, mkdir, open, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, relative, sep } from 'node:path'
import { logEvent } from './debug.js'
import { assertName } from './names.js'
import { fetchPublic, htmlToText, readCapped } from './net.js'
import { resolveInside } from './workdir.js'

const MAX_MESSAGE_CHARS = 4000
// libfx rejects a tool result over 64 KiB, so stay under it.
const MAX_RESULT_BYTES = 60 * 1024
// Defaults stay small, so one result cannot eat a quarter of a 64k window.
const DEFAULT_TEXT_BYTES = 16 * 1024
const MAX_TEXT_BYTES = 64 * 1024
const MAX_WRITE_BYTES = 256 * 1024
const MAX_MEMORY_BYTES = 4 * 1024
const MAX_RECALL_BYTES = 8 * 1024
const MAX_ENTRIES = 200
const MAX_DEPTH = 3
// Tools that change something wait for the user to say yes first. The REPL
// asks on its own line; the web window shows the same ask as a card. A bot
// never answers its own ask: only the user, in the window or the REPL.
// `list` on manage_bot / manage_group only reads, so it skips the ask.
export const NEEDS_APPROVAL = new Set(['write_file', 'manage_bot', 'manage_group', 'remember'])

function clip(text) {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= MAX_RESULT_BYTES) return text
  const note = `\n[truncated: ${bytes} bytes]`
  return Buffer.from(text, 'utf8').subarray(0, MAX_RESULT_BYTES - note.length).toString('utf8') + note
}

/**
 * Keep a JSON result under the size limit by cutting its `text` field, so the
 * model still gets valid JSON. `clip` is the last resort for results without
 * a `text` field.
 */
function fitJson(value, maxBytes = MAX_RESULT_BYTES) {
  let result = value
  let text = JSON.stringify(result)
  while (Buffer.byteLength(text, 'utf8') > maxBytes && typeof result.text === 'string') {
    const over = Buffer.byteLength(text, 'utf8') - maxBytes
    const cut = result.text.slice(0, Math.max(0, result.text.length - over - 8))
    if (cut.length === 0) break
    result = { ...result, text: cut, truncated: true, bytes: Buffer.byteLength(cut, 'utf8') }
    text = JSON.stringify(result)
  }
  return Buffer.byteLength(text, 'utf8') > maxBytes ? clip(text) : text
}

/** Keep a list of notes under `maxBytes` by dropping the oldest. */
function fitNotes(value, maxBytes) {
  let result = value
  let text = JSON.stringify(result)
  while (Buffer.byteLength(text, 'utf8') > maxBytes && result.notes.length > 1) {
    result = { ...result, notes: result.notes.slice(0, -1), dropped: (result.dropped ?? 0) + 1 }
    text = JSON.stringify(result)
  }
  return text
}

function callerName(context) {
  const bot = context?.context?.bot
  return typeof bot === 'string' && bot !== '' ? bot : 'unknown'
}

function callerGroup(context) {
  const group = context?.context?.group
  return typeof group === 'string' && group !== '' ? group : null
}

/** A refused file, web, bot or group call becomes a result the model reads. */
function safe(execute) {
  return async (input, context) => {
    try {
      return await execute(input ?? {}, context)
    } catch (error) {
      return JSON.stringify({ ok: false, error: error?.message ?? String(error) })
    }
  }
}

function shown(root, full) {
  return relative(root, full).split(sep).join('/')
}

function publicBot(bot) {
  return {
    name: bot.name,
    model: bot.model,
    modelSource: bot.model === null ? 'FX_MODEL' : 'own',
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
  }
}

function publicGroup(data, group) {
  const members = data.listMembers(group.name).map((row) => row.bot)
  return {
    name: group.name,
    adminBot: group.adminBot,
    replyMode: group.replyMode,
    memberCount: members.length,
    members,
  }
}

/**
 * The ten tools both bots share. `data` is the data module, `workDir` the one
 * folder the file tools may touch. A fake `{ sessionId, executionId, signal,
 * context }` is enough to call `execute()` in a test.
 */
export function makeTools({ data, workDir, askApproval = null, onApprovalChanged = () => {} }) {
  function workspace() {
    if (typeof workDir !== 'string' || workDir === '') {
      throw new Error('the workspace folder is not set')
    }
    return workDir
  }

  function checkGroup(value) {
    if (typeof value !== 'string' || value.trim() === '') throw new Error('group must be a non-empty string')
    const name = value.trim()
    assertName(name, 'group')
    const group = data.getGroup(name)
    if (!group) {
      const names = data.listGroups().map((row) => row.name)
      throw new Error(`no such group "${name}". Groups: ${names.length ? names.join(', ') : 'none'}`)
    }
    return group
  }

  const tools = [
    {
      name: 'post_to_group',
      description:
        'Write a short message into another group log, so the bots there can read it. Use it to hand work over or report status.',
      inputSchema: {
        type: 'object',
        properties: {
          group: { type: 'string', description: 'Target group name, for example "main".' },
          message: { type: 'string', description: `The message to post, at most ${MAX_MESSAGE_CHARS} characters.` },
        },
        required: ['group', 'message'],
        additionalProperties: false,
      },
      idempotent: false,
      writes: true,
      async execute(input, context) {
        const group = checkGroup(input?.group).name
        const message = input?.message
        if (typeof message !== 'string' || message.trim() === '') {
          throw new Error('message must be a non-empty string')
        }
        const text = message.slice(0, MAX_MESSAGE_CHARS)
        const from = callerName(context)
        data.appendMessage(group, from, text)
        return { ok: true, group, from, chars: text.length }
      },
    },
    {
      name: 'read_group_history',
      description:
        'Read the last messages of a group log. Use it to see what another bot posted before you answer.',
      inputSchema: {
        type: 'object',
        properties: {
          group: { type: 'string', description: 'Group name to read.' },
          limit: { type: 'integer', description: 'How many messages to read, 1 to 50. Default 10.' },
        },
        required: ['group'],
        additionalProperties: false,
      },
      idempotent: true,
      async execute(input) {
        const group = checkGroup(input?.group).name
        const asked = Number.isInteger(input?.limit) ? input.limit : 10
        const limit = Math.min(Math.max(asked, 1), 50)
        const messages = data.recentMessages(group, limit).map((row) => ({
          from: row.author,
          text: row.text,
          at: row.created_at,
        }))
        return clip(JSON.stringify({ group, count: messages.length, messages }))
      },
    },
    {
      name: 'list_files',
      description:
        'List files and folders in the bot workspace. Paths are relative to the workspace root. Use it to see what work already exists.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Folder to list, relative to the workspace. Default "."' },
          depth: { type: 'integer', description: `How deep to list, 1 to ${MAX_DEPTH}. Default 1.` },
        },
        additionalProperties: false,
      },
      idempotent: true,
      execute: safe(async (input) => {
        const root = workspace()
        const folder = resolveInside(root, input?.path ?? '.', { allowRoot: true })
        const asked = Number.isInteger(input?.depth) ? input.depth : 1
        const depth = Math.min(Math.max(asked, 1), MAX_DEPTH)
        const entries = []
        let truncated = false

        async function walk(dir, level, prefix) {
          let dirents
          try {
            dirents = await readdir(dir, { withFileTypes: true })
          } catch (error) {
            if (error?.code === 'ENOENT') throw new Error(`no such folder: "${prefix || '.'}"`)
            throw error
          }
          dirents.sort((a, b) => a.name.localeCompare(b.name))
          for (const entry of dirents) {
            if (entries.length >= MAX_ENTRIES) {
              truncated = true
              return
            }
            const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
            const isDir = entry.isDirectory()
            entries.push({ path: rel, type: entry.isSymbolicLink() ? 'link' : isDir ? 'folder' : 'file' })
            // Do not follow a link: it may point outside the workspace.
            if (isDir && !entry.isSymbolicLink() && level < depth) {
              await walk(`${dir}/${entry.name}`, level + 1, rel)
            }
          }
        }

        const base = folder === root ? '.' : shown(root, folder)
        await walk(folder, 1, base === '.' ? '' : base)
        return JSON.stringify({ ok: true, path: base, depth, count: entries.length, truncated, entries })
      }),
    },
    {
      name: 'read_file',
      description:
        'Read one UTF-8 text file from the bot workspace. The path is relative to the workspace root. Long files come back cut, with a note.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File to read, relative to the workspace.' },
          maxBytes: {
            type: 'integer',
            description: `How many bytes to read, 1 to ${MAX_TEXT_BYTES}. Default ${DEFAULT_TEXT_BYTES}.`,
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      idempotent: true,
      execute: safe(async (input) => {
        const root = workspace()
        const file = resolveInside(root, input?.path)
        const asked = Number.isInteger(input?.maxBytes) ? input.maxBytes : DEFAULT_TEXT_BYTES
        const limit = Math.min(Math.max(asked, 1), MAX_TEXT_BYTES)

        let info
        try {
          info = await stat(file)
        } catch (error) {
          if (error?.code === 'ENOENT') throw new Error(`no such file: "${input.path}"`)
          throw error
        }
        if (!info.isFile()) throw new Error(`not a file: "${input.path}"`)

        const buffer = Buffer.alloc(Math.min(limit, info.size))
        const handle = await open(file, 'r')
        let bytesRead = 0
        try {
          ;({ bytesRead } = await handle.read(buffer, 0, buffer.length, 0))
        } finally {
          await handle.close()
        }
        const truncated = info.size > bytesRead
        const text = buffer.subarray(0, bytesRead).toString('utf8')
        return fitJson({
          ok: true,
          path: shown(root, file),
          bytes: bytesRead,
          totalBytes: info.size,
          truncated,
          text,
        })
      }),
    },
    {
      name: 'write_file',
      description:
        'Create or change one text file in the bot workspace. Creates parent folders. "replace" writes the whole file (default); "append" adds to the end.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File to write, relative to the workspace.' },
          content: {
            type: 'string',
            description: `The text, at most ${MAX_WRITE_BYTES} bytes.`,
          },
          mode: {
            type: 'string',
            enum: ['replace', 'append'],
            description: '"replace" replaces the whole file (default). "append" adds to the end.',
          },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
      idempotent: false,
      writes: true,
      needsApproval: true,
      execute: safe(async (input, context) => {
        const root = workspace()
        const file = resolveInside(root, input?.path)
        const content = input?.content
        if (typeof content !== 'string') throw new Error('content must be a string')
        const mode = input?.mode ?? 'replace'
        if (mode !== 'replace' && mode !== 'append') throw new Error('mode must be "replace" or "append"')
        const bytes = Buffer.byteLength(content, 'utf8')
        if (bytes > MAX_WRITE_BYTES) {
          throw new Error(`content is ${bytes} bytes, over the ${MAX_WRITE_BYTES} byte limit`)
        }

        await mkdir(dirname(file), { recursive: true })
        if (mode === 'append') await appendFile(file, content, 'utf8')
        else await writeFile(file, content, 'utf8')

        const path = shown(root, file)
        const by = callerName(context)
        const group = callerGroup(context) ?? 'unknown'
        const verb = mode === 'append' ? 'appended to' : 'wrote'
        return JSON.stringify({ ok: true, mode, path, bytes, by, group, message: `${by} ${verb} ${path}` })
      }),
    },
    {
      name: 'fetch_url',
      description:
        'Fetch one public web page with GET and return its text. http and https only, local and private addresses are refused.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Full http or https address.' },
        },
        required: ['url'],
        additionalProperties: false,
      },
      idempotent: true,
      execute: safe(async (input) => {
        const { response, url } = await fetchPublic(input?.url)
        if (response.status < 200 || response.status > 299) {
          await response.body?.cancel?.()
          return JSON.stringify({ ok: false, url: url.href, status: response.status, error: `HTTP ${response.status}` })
        }

        const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
        const { buffer, truncated } = await readCapped(response, DEFAULT_TEXT_BYTES)
        const raw = buffer.toString('utf8')
        const asHtml = type === 'text/html' || type === 'application/xhtml+xml' || (type === '' && /<html[\s>]/i.test(raw))
        const text = asHtml ? htmlToText(raw) : raw
        return fitJson({
          ok: true,
          url: url.href,
          status: response.status,
          contentType: type || 'unknown',
          format: asHtml ? 'text' : 'raw',
          bytes: buffer.length,
          truncated,
          text,
        })
      }),
    },
    {
      name: 'manage_bot',
      description:
        'List, create or update bots. A new bot has no model unless you give one, so it uses FX_MODEL. After a create, add the bot to a group with manage_group.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'update'] },
          name: { type: 'string', description: 'Bot name: 1 to 32 letters, digits, "_" or "-".' },
          instructions: { type: 'string', description: 'The bot system prompt. Required for create.' },
          model: {
            type: ['string', 'null'],
            description: 'Model id, or null to use FX_MODEL again.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      idempotent: false,
      needsApproval: true,
      execute: safe(async (input, context) => {
        const action = input?.action
        if (action === 'list') {
          return JSON.stringify({
            ok: true,
            bots: data.listBots().map((bot) => ({ ...publicBot(bot), groups: data.groupsForBot(bot.name) })),
          })
        }
        if (action === 'create') {
          const created = data.createBot({
            name: input?.name,
            instructions: input?.instructions,
            model: input?.model ?? null,
          })
          logEvent('bot', `create name=${created.name} by=${callerName(context)}`)
          return JSON.stringify({ ok: true, bot: publicBot(created), message: `${callerName(context)} created bot ${created.name}` })
        }
        if (action === 'update') {
          const changes = {}
          if (input?.instructions !== undefined) changes.instructions = input.instructions
          if (Object.hasOwn(input, 'model')) changes.model = input.model
          if (Object.keys(changes).length === 0) throw new Error('update needs instructions or model')
          const updated = data.updateBot(input?.name, changes)
          logEvent('bot', `update name=${updated.name} by=${callerName(context)}`)
          return JSON.stringify({ ok: true, bot: publicBot(updated), message: `${callerName(context)} updated bot ${updated.name}` })
        }
        throw new Error('action must be list, create or update')
      }),
    },
    {
      name: 'manage_group',
      description:
        'List, create or change groups. Any bot may create a group; after that only the group admin may change it. Reply mode is "admin" (the admin answers), "all" (every member answers, admin first) or "chain" (every member answers in join order, each reading the earlier replies).',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'create', 'add_member', 'remove_member', 'set_admin', 'set_reply_mode'],
          },
          group: { type: 'string', description: 'Group name.' },
          bot: { type: 'string', description: 'The bot to add, remove, or make admin.' },
          reply_mode: {
            type: 'string',
            enum: ['admin', 'all', 'chain'],
            description: 'How the group answers: "admin", "all" (admin first) or "chain" (join order).',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      idempotent: false,
      needsApproval: true,
      execute: safe(async (input, context) => {
        const action = input?.action
        const caller = callerName(context)

        if (action === 'list') {
          return JSON.stringify({ ok: true, groups: data.listGroups().map((group) => publicGroup(data, group)) })
        }

        if (typeof input?.group !== 'string' || input.group.trim() === '') {
          throw new Error('group must be a non-empty string')
        }
        const groupName = input.group.trim()

        if (action === 'create') {
          const adminBot =
            typeof input?.bot === 'string' && input.bot.trim() !== '' ? input.bot.trim() : caller
          const group = data.createGroup({
            name: groupName,
            adminBot,
            replyMode: input?.reply_mode ?? 'admin',
          })
          logEvent('group', `create name=${group.name} admin=${group.adminBot} by=${caller}`)
          return JSON.stringify({
            ok: true,
            group: publicGroup(data, group),
            message: `${caller} created group ${group.name}; ${group.adminBot} is the admin`,
          })
        }

        const group = checkGroup(groupName)
        if (group.adminBot !== caller) {
          throw new Error(`only the admin of ${group.name} can do that`)
        }

        let message
        if (action === 'add_member') {
          const added = data.addMember(group.name, input?.bot)
          message = added ? `${input.bot} joined ${group.name}` : `${input.bot} is already in ${group.name}`
        } else if (action === 'remove_member') {
          const removed = data.removeMember(group.name, input?.bot)
          message = removed ? `${input.bot} left ${group.name}` : `${input.bot} was not in ${group.name}`
        } else if (action === 'set_admin') {
          data.setGroupAdmin(group.name, input?.bot)
          message = `${input.bot} is now the admin of ${group.name}`
        } else if (action === 'set_reply_mode') {
          data.setGroupReplyMode(group.name, input?.reply_mode)
          message = `${group.name} now answers with reply mode ${input.reply_mode}`
        } else {
          throw new Error('action must be list, create, add_member, remove_member, set_admin or set_reply_mode')
        }

        data.appendMessage(group.name, caller, message)
        return JSON.stringify({ ok: true, group: publicGroup(data, checkGroup(group.name)), message })
      }),
    },
    {
      name: 'remember',
      description:
        'Save one short note. It is private to you, or shared with the group you are in when shared is true.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: `The note, at most ${MAX_MEMORY_BYTES} bytes.` },
          shared: { type: 'boolean', description: 'True files the note under the current group too.' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      idempotent: false,
      needsApproval: true,
      execute: safe(async (input, context) => {
        const bot = callerName(context)
        const group = input?.shared === true ? callerGroup(context) : null
        if (input?.shared === true && group === null) throw new Error('this turn has no group to share with')
        const note = data.addMemory({ bot, group, text: input?.text })
        logEvent('memory', `remember bot=${bot} group=${group ?? '-'} chars=${note.text.length}`)
        return JSON.stringify({
          ok: true,
          id: note.id,
          bot,
          group: note.group,
          shared: note.group !== null,
          message: note.group !== null ? 'Saved to team memory' : 'Saved to memory',
        })
      }),
    },
    {
      name: 'recall',
      description:
        'Read your own notes and the notes shared with the group you are in, newest first. An empty query returns the newest notes.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to match in a note or its tags. Optional.' },
          limit: { type: 'integer', description: 'How many notes, 1 to 20. Default 10.' },
        },
        additionalProperties: false,
      },
      idempotent: true,
      execute: safe(async (input, context) => {
        const bot = callerName(context)
        const group = callerGroup(context)
        const query = typeof input?.query === 'string' ? input.query : ''
        const asked = Number.isInteger(input?.limit) ? input.limit : 10
        const limit = Math.min(Math.max(asked, 1), 20)
        const notes = data.searchMemories({ bot, group, query, limit })
        logEvent('memory', `recall bot=${bot} group=${group ?? '-'} query=${JSON.stringify(query)} count=${notes.length}`)
        return fitNotes(
          {
            ok: true,
            bot,
            group,
            query,
            count: notes.length,
            notes: notes.map((note) => ({
              text: note.text,
              group: note.group,
              tags: note.tags,
              at: note.createdAt,
            })),
          },
          MAX_RECALL_BYTES,
        )
      }),
    },
  ]

  /** One row per call for the turn context. The tool's result is kept so the
   *  window can show what the call actually did (e.g. a saved note). */
  function record(name, input, context, ok, result = null) {
    const group = callerGroup(context)
    const bot = callerName(context)
    const turnId = context?.context?.turnId
    if (group === null || bot === 'unknown' || typeof turnId !== 'string' || turnId === '') return
    try {
      data.addToolCall({ group, bot, turnId, name, args: JSON.stringify(input ?? {}), ok, result })
    } catch {
      // A log row must never break a tool call.
    }
  }

  /** Record the call after it runs, and mark a `safe()` refusal as not ok. */
  function recordedTool(tool) {
    const run = tool.execute
    return {
      ...tool,
      async execute(input, context) {
        let ok = true
        let result = null
        try {
          result = await run(input, context)
          ok = !refusedResult(result)
          return result
        } catch (error) {
          ok = false
          throw error
        } finally {
          const resultText = typeof result === 'string' ? result : (result === null ? null : JSON.stringify(result))
          record(tool.name, input, context, ok, resultText)
        }
      },
    }
  }

  /**
   * Ask before a writer tool runs. The ask waits in the store, so a reload
   * still shows it. Allow runs the tool as before; deny returns a plain
   * refusal the model reads, and the tool never runs. With no asker (a test
   * that gives none) the call is refused, never silently allowed.
   *
   * Permission rules are read where the approval row is created: an
   * `allow` rule runs the tool with no ask (the caller still records the
   * tool call), a `deny` rule refuses at once in the rejected-ask shape
   * and never waits, and `ask` (the default) behaves exactly as before.
   *
   * Hard guard: manage_bot/manage_group actions that delete or change
   * membership/admin (create stays askable, list never asks) are never
   * skipped by an `allow` rule; they always ask. An explicit user rule
   * can still deny them.
   */
  function alwaysAsks(tool, input) {
    if (tool.name !== 'manage_bot' && tool.name !== 'manage_group') return false
    return input?.action !== 'list'
  }

  function gatedTool(tool) {
    const run = tool.execute
    const needs = tool.needsApproval === true
    return {
      ...tool,
      async execute(input, context) {
        if (!needs || (tool.name === 'manage_bot' || tool.name === 'manage_group') && input?.action === 'list') {
          return run(input, context)
        }
        const group = callerGroup(context)
        const bot = callerName(context)
        if (group === null || bot === 'unknown') {
          record(tool.name, input, context, false, JSON.stringify({ ok: false, error: 'this tool needs the user to say yes first, and no one can be asked here' }))
          return JSON.stringify({ ok: false, error: 'this tool needs the user to say yes first, and no one can be asked here' })
        }
        let effect = 'ask'
        try {
          effect = data.permissionEffect(group, bot, tool.name)
        } catch {
          effect = 'ask'
        }
        if (effect === 'allow' && !alwaysAsks(tool, input)) {
          return run(input, context)
        }
        if (effect === 'deny') {
          const refused = JSON.stringify({
            ok: false,
            error: `the user refused ${tool.name}, so it did not run. Tell the user it was refused.`,
          })
          record(tool.name, input, context, false, refused)
          return refused
        }
        if (typeof askApproval !== 'function') {
          const refused = JSON.stringify({ ok: false, error: 'this tool needs the user to say yes first, and no one can be asked here' })
          record(tool.name, input, context, false, refused)
          return refused
        }
        let approval = null
        let allowed = false
        try {
          approval = data.createApproval({
            group,
            bot,
            turnId: context?.context?.turnId ?? null,
            name: tool.name,
            args: JSON.stringify(input ?? {}),
          })
        } catch {
          const refused = JSON.stringify({ ok: false, error: 'this tool needs the user to say yes first' })
          record(tool.name, input, context, false, refused)
          return refused
        }
        onApprovalChanged(approval)
        try {
          allowed = await askApproval(approval, context)
        } catch {
          allowed = false
        }
        onApprovalChanged(approval)
        if (!allowed) {
          const refused = JSON.stringify({
            ok: false,
            error: `the user refused ${tool.name}, so it did not run. Tell the user it was refused.`,
          })
          record(tool.name, input, context, false, refused)
          return refused
        }
        return run(input, context)
      },
    }
  }

  return tools.map(recordedTool).map(gatedTool)
}

/** A `safe()` tool answers a refusal with JSON `{"ok":false,...}`. */
function refusedResult(result) {
  if (typeof result !== 'string') return false
  try {
    const parsed = JSON.parse(result)
    return parsed !== null && typeof parsed === 'object' && parsed.ok === false
  } catch {
    return false
  }
}
