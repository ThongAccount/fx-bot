import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertName } from './names.js'

/**
 * All of the app's own data lives here: bots, groups, members, session ids,
 * messages and memories.
 *
 * A server-backed version swaps this file for a Postgres or MySQL client and
 * must keep the same functions and the same shapes. It must also add what one
 * SQLite file gives us for free:
 * - real transactions around read-modify-write, such as get-or-create of a
 *   session id, so two workers cannot insert two ids for one group+bot;
 * - safe concurrent writers: a unique key on (group_name, bot) plus retry on
 *   a write conflict;
 * - one writer per session. libfx runs a session's turn in one process, but
 *   the session id map is shared, so a server version needs a lease or a queue
 *   to stop two turns from writing the same session row at the same time.
 *
 * The column is `group_name`, not `group`, because `group` is a SQL keyword.
 */

const REPLY_MODES = new Set(['admin', 'all'])
const MAX_INSTRUCTIONS_BYTES = 60 * 1024
const MAX_MODEL_CHARS = 200
const MAX_MEMORY_BYTES = 4 * 1024

function stamp() {
  return new Date().toISOString()
}

function checkText(value, what, maxBytes) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${what} must be a non-empty string`)
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new Error(`${what} is over ${maxBytes} bytes`)
  }
  return value
}

function checkModel(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new Error('model must be a string or null')
  const text = value.trim()
  if (text === '') return null
  if (text.length > MAX_MODEL_CHARS) throw new Error(`model must be at most ${MAX_MODEL_CHARS} characters`)
  return text
}

function checkReplyMode(value) {
  if (!REPLY_MODES.has(value)) throw new Error('reply_mode must be "admin" or "all"')
  return value
}

function botRow(row) {
  return {
    name: row.name,
    instructions: row.instructions,
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function groupRow(row) {
  return {
    name: row.name,
    adminBot: row.admin_bot,
    replyMode: row.reply_mode,
    createdAt: row.created_at,
  }
}

export function openData({ file }) {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS bots (
      name TEXT PRIMARY KEY,
      instructions TEXT NOT NULL,
      model TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS groups (
      name TEXT PRIMARY KEY,
      admin_bot TEXT NOT NULL,
      reply_mode TEXT NOT NULL DEFAULT 'admin',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_members (
      group_name TEXT NOT NULL,
      bot TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (group_name, bot)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      group_name TEXT NOT NULL,
      bot TEXT NOT NULL,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (group_name, bot)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_name TEXT NOT NULL,
      author TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_by_group ON messages (group_name, id);
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot TEXT NOT NULL,
      group_name TEXT,
      text TEXT NOT NULL,
      tags TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memories_by_bot ON memories (bot, id);
  `)

  const readSession = db.prepare('SELECT session_id FROM sessions WHERE group_name = ? AND bot = ?')
  const writeSession = db.prepare(`
    INSERT INTO sessions (group_name, bot, session_id, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (group_name, bot) DO UPDATE SET
      session_id = excluded.session_id,
      created_at = excluded.created_at
  `)
  const insertMessage = db.prepare('INSERT INTO messages (group_name, author, text, created_at) VALUES (?, ?, ?, ?)')
  const readMessages = db.prepare('SELECT author, text, created_at FROM messages WHERE group_name = ? ORDER BY id DESC LIMIT ?')

  const readBots = db.prepare('SELECT name, instructions, model, created_at, updated_at FROM bots ORDER BY name')
  const readBot = db.prepare('SELECT name, instructions, model, created_at, updated_at FROM bots WHERE name = ?')
  const insertBot = db.prepare('INSERT INTO bots (name, instructions, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
  const writeBot = db.prepare('UPDATE bots SET instructions = ?, model = ?, updated_at = ? WHERE name = ?')

  const readGroups = db.prepare('SELECT name, admin_bot, reply_mode, created_at FROM groups ORDER BY name')
  const readGroup = db.prepare('SELECT name, admin_bot, reply_mode, created_at FROM groups WHERE name = ?')
  const insertGroup = db.prepare('INSERT INTO groups (name, admin_bot, reply_mode, created_at) VALUES (?, ?, ?, ?)')
  const writeAdmin = db.prepare('UPDATE groups SET admin_bot = ? WHERE name = ?')
  const writeReplyMode = db.prepare('UPDATE groups SET reply_mode = ? WHERE name = ?')

  const insertMember = db.prepare('INSERT OR IGNORE INTO group_members (group_name, bot, joined_at) VALUES (?, ?, ?)')
  const deleteMember = db.prepare('DELETE FROM group_members WHERE group_name = ? AND bot = ?')

  const dropBot = db.prepare('DELETE FROM bots WHERE name = ?')
  const dropBotMembers = db.prepare('DELETE FROM group_members WHERE bot = ?')
  const dropBotSessions = db.prepare('DELETE FROM sessions WHERE bot = ?')
  const dropBotMemories = db.prepare('DELETE FROM memories WHERE bot = ?')
  const countBotGroups = db.prepare('SELECT COUNT(*) AS n FROM group_members WHERE bot = ?')
  const countBotSessions = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE bot = ?')
  const countBotMemories = db.prepare('SELECT COUNT(*) AS n FROM memories WHERE bot = ?')

  const dropGroup = db.prepare('DELETE FROM groups WHERE name = ?')
  const dropGroupMembers = db.prepare('DELETE FROM group_members WHERE group_name = ?')
  const dropGroupSessions = db.prepare('DELETE FROM sessions WHERE group_name = ?')
  const dropGroupMessages = db.prepare('DELETE FROM messages WHERE group_name = ?')
  const dropGroupMemories = db.prepare('DELETE FROM memories WHERE group_name = ?')
  const countGroupMembers = db.prepare('SELECT COUNT(*) AS n FROM group_members WHERE group_name = ?')
  const countGroupSessions = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE group_name = ?')
  const countGroupMessages = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE group_name = ?')
  const countGroupMemories = db.prepare('SELECT COUNT(*) AS n FROM memories WHERE group_name = ?')
  const readMember = db.prepare('SELECT joined_at FROM group_members WHERE group_name = ? AND bot = ?')
  const readMembers = db.prepare('SELECT bot, joined_at FROM group_members WHERE group_name = ? ORDER BY bot')
  const readGroupsForBot = db.prepare('SELECT group_name FROM group_members WHERE bot = ? ORDER BY group_name')

  const insertMemory = db.prepare('INSERT INTO memories (bot, group_name, text, tags, created_at) VALUES (?, ?, ?, ?, ?)')
  const readMemories = db.prepare(`
    SELECT id, bot, group_name, text, tags, created_at FROM memories
    WHERE (bot = ? OR group_name = ?)
      AND (text LIKE ? OR IFNULL(tags, '') LIKE ?)
    ORDER BY id DESC LIMIT ?
  `)

  const data = {
    file,

    getSessionId(group, bot) {
      assertName(group, 'group')
      assertName(bot, 'bot')
      const row = readSession.get(group, bot)
      return row ? row.session_id : null
    },

    setSessionId(group, bot, sessionId) {
      assertName(group, 'group')
      assertName(bot, 'bot')
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new Error('sessionId must be a non-empty string')
      }
      writeSession.run(group, bot, sessionId, stamp())
      return sessionId
    },

    appendMessage(group, author, text) {
      assertName(group, 'group')
      if (typeof author !== 'string' || author === '') throw new Error('author must be a non-empty string')
      if (typeof text !== 'string' || text.trim() === '') throw new Error('text must be a non-empty string')
      const createdAt = stamp()
      insertMessage.run(group, author, text, createdAt)
      return { group, author, text, createdAt }
    },

    recentMessages(group, limit = 10) {
      assertName(group, 'group')
      const n = Math.max(1, Math.trunc(limit) || 10)
      return readMessages.all(group, n).reverse()
    },

    listBots() {
      return readBots.all().map(botRow)
    },

    getBot(name) {
      assertName(name, 'bot')
      const row = readBot.get(name)
      return row ? botRow(row) : null
    },

    createBot({ name, instructions, model = null }) {
      assertName(name, 'bot')
      checkText(instructions, 'instructions', MAX_INSTRUCTIONS_BYTES)
      const cleanModel = checkModel(model)
      if (readBot.get(name)) throw new Error(`bot "${name}" already exists`)
      const at = stamp()
      insertBot.run(name, instructions, cleanModel, at, at)
      return data.getBot(name)
    },

    updateBot(name, changes = {}) {
      assertName(name, 'bot')
      const current = data.getBot(name)
      if (!current) throw new Error(`no such bot "${name}"`)
      const instructions =
        changes.instructions === undefined
          ? current.instructions
          : checkText(changes.instructions, 'instructions', MAX_INSTRUCTIONS_BYTES)
      const model = changes.model === undefined ? current.model : checkModel(changes.model)
      writeBot.run(instructions, model, stamp(), name)
      return data.getBot(name)
    },

    listGroups() {
      return readGroups.all().map(groupRow)
    },

    getGroup(name) {
      assertName(name, 'group')
      const row = readGroup.get(name)
      return row ? groupRow(row) : null
    },

    createGroup({ name, adminBot, replyMode = 'admin' }) {
      assertName(name, 'group')
      assertName(adminBot, 'bot')
      checkReplyMode(replyMode)
      if (readGroup.get(name)) throw new Error(`group "${name}" already exists`)
      if (!readBot.get(adminBot)) throw new Error(`no such bot "${adminBot}"`)
      insertGroup.run(name, adminBot, replyMode, stamp())
      insertMember.run(name, adminBot, stamp())
      return data.getGroup(name)
    },

    setGroupAdmin(name, bot) {
      assertName(name, 'group')
      assertName(bot, 'bot')
      if (!readGroup.get(name)) throw new Error(`no such group "${name}"`)
      if (!readBot.get(bot)) throw new Error(`no such bot "${bot}"`)
      writeAdmin.run(bot, name)
      insertMember.run(name, bot, stamp())
      return data.getGroup(name)
    },

    setGroupReplyMode(name, mode) {
      assertName(name, 'group')
      checkReplyMode(mode)
      if (!readGroup.get(name)) throw new Error(`no such group "${name}"`)
      writeReplyMode.run(mode, name)
      return data.getGroup(name)
    },

    addMember(group, bot) {
      assertName(group, 'group')
      assertName(bot, 'bot')
      if (!readGroup.get(group)) throw new Error(`no such group "${group}"`)
      if (!readBot.get(bot)) throw new Error(`no such bot "${bot}"`)
      const before = readMember.get(group, bot)
      insertMember.run(group, bot, stamp())
      return before === undefined
    },

    removeMember(group, bot) {
      assertName(group, 'group')
      assertName(bot, 'bot')
      if (!readGroup.get(group)) throw new Error(`no such group "${group}"`)
      const group_ = data.getGroup(group)
      if (group_.adminBot === bot) throw new Error(`cannot remove the admin "${bot}" from "${group}"`)
      return deleteMember.run(group, bot).changes > 0
    },

    isMember(group, bot) {
      return readMember.get(group, bot) !== undefined
    },

    /** What a bot delete removes, so the REPL can print it first. */
    botFootprint(name) {
      assertName(name, 'bot')
      if (!readBot.get(name)) throw new Error(`no such bot "${name}"`)
      return {
        groups: Number(countBotGroups.get(name).n),
        sessions: Number(countBotSessions.get(name).n),
        notes: Number(countBotMemories.get(name).n),
      }
    },

    deleteBot(name) {
      assertName(name, 'bot')
      const footprint = data.botFootprint(name)
      dropBotMembers.run(name)
      dropBotSessions.run(name)
      dropBotMemories.run(name)
      dropBot.run(name)
      return footprint
    },

    /** What a group delete removes: its rows, its sessions and its log. */
    groupFootprint(name) {
      assertName(name, 'group')
      if (!readGroup.get(name)) throw new Error(`no such group "${name}"`)
      return {
        members: Number(countGroupMembers.get(name).n),
        sessions: Number(countGroupSessions.get(name).n),
        messages: Number(countGroupMessages.get(name).n),
        notes: Number(countGroupMemories.get(name).n),
      }
    },

    deleteGroup(name) {
      assertName(name, 'group')
      const footprint = data.groupFootprint(name)
      dropGroupMembers.run(name)
      dropGroupSessions.run(name)
      dropGroupMessages.run(name)
      dropGroupMemories.run(name)
      dropGroup.run(name)
      return footprint
    },

    listMembers(group) {
      assertName(group, 'group')
      return readMembers.all(group).map((row) => ({ bot: row.bot, joinedAt: row.joined_at }))
    },

    groupsForBot(bot) {
      assertName(bot, 'bot')
      return readGroupsForBot.all(bot).map((row) => row.group_name)
    },

    /** group null means the note is private to that bot. */
    addMemory({ bot, group = null, text, tags = null }) {
      assertName(bot, 'bot')
      if (group !== null && group !== undefined) assertName(group, 'group')
      checkText(text, 'text', MAX_MEMORY_BYTES)
      const cleanTags = typeof tags === 'string' && tags.trim() !== '' ? tags.trim() : null
      const result = insertMemory.run(bot, group ?? null, text, cleanTags, stamp())
      return {
        id: Number(result.lastInsertRowid),
        bot,
        group: group ?? null,
        text,
        tags: cleanTags,
        createdAt: stamp(),
      }
    },

    /** The bot's own notes plus notes shared with `group`, newest first. */
    searchMemories({ bot, group = null, query = '', limit = 10 }) {
      assertName(bot, 'bot')
      if (group !== null) assertName(group, 'group')
      const n = Math.min(Math.max(Math.trunc(Number(limit)) || 10, 1), 20)
      const like = `%${String(query ?? '')}%`
      return readMemories.all(bot, group, like, like, n).map((row) => ({
        id: row.id,
        bot: row.bot,
        group: row.group_name,
        text: row.text,
        tags: row.tags,
        createdAt: row.created_at,
      }))
    },

    close() {
      db.close()
    },
  }

  return data
}
