import { mkdir, open, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, relative, sep } from 'node:path'
import { assertName } from './names.js'
import { fetchPublic, htmlToText, readCapped } from './web.js'
import { resolveInside } from './workdir.js'

const MAX_MESSAGE_CHARS = 4000
// libfx rejects a tool result over 64 KiB, so stay under it.
const MAX_RESULT_BYTES = 60 * 1024
// Same limit for text that the file and web tools return.
const MAX_TEXT_BYTES = 64 * 1024
const MAX_WRITE_BYTES = 256 * 1024
const MAX_ENTRIES = 200
const MAX_DEPTH = 3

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
function fitJson(value) {
  let result = value
  let text = JSON.stringify(result)
  while (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES && typeof result.text === 'string') {
    const over = Buffer.byteLength(text, 'utf8') - MAX_RESULT_BYTES
    const cut = result.text.slice(0, Math.max(0, result.text.length - over - 8))
    if (cut.length === 0) break
    result = { ...result, text: cut, truncated: true, bytes: Buffer.byteLength(cut, 'utf8') }
    text = JSON.stringify(result)
  }
  return Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES ? clip(text) : text
}

function callerName(context) {
  const bot = context?.context?.bot
  return typeof bot === 'string' && bot !== '' ? bot : 'unknown'
}

function callerGroup(context) {
  const group = context?.context?.group
  return typeof group === 'string' && group !== '' ? group : 'unknown'
}

/** A refused file or web call becomes a result the model can read, not a throw. */
function safe(execute) {
  return async (input, context) => {
    try {
      return await execute(input, context)
    } catch (error) {
      return JSON.stringify({ ok: false, error: error?.message ?? String(error) })
    }
  }
}

function shown(root, full) {
  return relative(root, full).split(sep).join('/')
}

/**
 * The tools both bots share. `data` is the data module, `groups` the known
 * groups, `workDir` the one folder the file tools may touch. A fake
 * `{ sessionId, executionId, signal, context }` is enough to call `execute()`
 * in a test.
 */
export function makeTools({ data, groups, workDir }) {
  const known = new Set(groups)

  function checkGroup(value) {
    if (typeof value !== 'string' || !known.has(value)) {
      throw new Error(`Unknown group "${value ?? ''}". Groups: ${[...known].join(', ')}`)
    }
    assertName(value, 'group')
    return value
  }

  function workspace() {
    if (typeof workDir !== 'string' || workDir === '') {
      throw new Error('the workspace folder is not set')
    }
    return workDir
  }

  return [
    {
      name: 'post_to_group',
      description:
        'Write a short message into another group log, so the bots there can read it. Use it to hand work over or report status.',
      inputSchema: {
        type: 'object',
        properties: {
          group: { type: 'string', description: 'Target group name, for example "main" or "side".' },
          message: { type: 'string', description: `The message to post, at most ${MAX_MESSAGE_CHARS} characters.` },
        },
        required: ['group', 'message'],
        additionalProperties: false,
      },
      idempotent: false,
      writes: true,
      async execute(input, context) {
        const group = checkGroup(input?.group)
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
        const group = checkGroup(input?.group)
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
        // Paths stay relative to the workspace root, not to the listed folder.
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
            description: `How many bytes to read, 1 to ${MAX_TEXT_BYTES}. Default ${MAX_TEXT_BYTES}.`,
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      idempotent: true,
      execute: safe(async (input) => {
        const root = workspace()
        const file = resolveInside(root, input?.path)
        const asked = Number.isInteger(input?.maxBytes) ? input.maxBytes : MAX_TEXT_BYTES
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
        'Create or replace one text file in the bot workspace. Creates parent folders. The path is relative to the workspace root.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File to write, relative to the workspace.' },
          content: {
            type: 'string',
            description: `The whole new text, at most ${MAX_WRITE_BYTES} bytes. It replaces the old file.`,
          },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
      idempotent: false,
      writes: true,
      execute: safe(async (input, context) => {
        const root = workspace()
        const file = resolveInside(root, input?.path)
        const content = input?.content
        if (typeof content !== 'string') throw new Error('content must be a string')
        const bytes = Buffer.byteLength(content, 'utf8')
        if (bytes > MAX_WRITE_BYTES) {
          throw new Error(`content is ${bytes} bytes, over the ${MAX_WRITE_BYTES} byte limit`)
        }

        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, content, 'utf8')

        const path = shown(root, file)
        const by = callerName(context)
        const group = callerGroup(context)
        return JSON.stringify({ ok: true, path, bytes, by, group, message: `${by} wrote ${path}` })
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
        const { buffer, truncated } = await readCapped(response, MAX_TEXT_BYTES)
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
  ]
}
