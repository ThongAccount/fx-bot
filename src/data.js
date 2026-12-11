import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertName } from './names.js'

/**
 * All of the app's own data lives here, behind five functions:
 *   getSessionId(group, bot)
 *   setSessionId(group, bot, sessionId)
 *   appendMessage(group, author, text)
 *   recentMessages(group, limit)
 *   listGroups()
 *
 * A server-backed version swaps this file for a Postgres or MySQL client and
 * must keep the same five functions and the same shapes. It must also add what
 * one SQLite file gives us for free:
 * - real transactions around read-modify-write, such as get-or-create of a
 *   session id, so two workers cannot insert two ids for one group+bot;
 * - safe concurrent writers: a unique key on (group_name, bot) plus retry on
 *   a write conflict;
 * - one writer per session. libfx runs a session's turn in one process, but
 *   the session id map is shared, so a server version needs a lease or a queue
 *   to stop two turns from writing the same session row at the same time.
 */
export function openData({ file, bots = [], groups = [] }) {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS bots (
      name TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS groups (
      name TEXT PRIMARY KEY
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
  `)

  const insertBot = db.prepare('INSERT OR IGNORE INTO bots (name) VALUES (?)')
  const insertGroup = db.prepare('INSERT OR IGNORE INTO groups (name) VALUES (?)')
  for (const bot of bots) insertBot.run(bot)
  for (const group of groups) insertGroup.run(group)

  const readSession = db.prepare('SELECT session_id FROM sessions WHERE group_name = ? AND bot = ?')
  const writeSession = db.prepare(`
    INSERT INTO sessions (group_name, bot, session_id, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (group_name, bot) DO UPDATE SET
      session_id = excluded.session_id,
      created_at = excluded.created_at
  `)
  const insertMessage = db.prepare('INSERT INTO messages (group_name, author, text, created_at) VALUES (?, ?, ?, ?)')
  const readMessages = db.prepare('SELECT author, text, created_at FROM messages WHERE group_name = ? ORDER BY id DESC LIMIT ?')
  const readGroups = db.prepare('SELECT name FROM groups ORDER BY name')

  return {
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
      writeSession.run(group, bot, sessionId, new Date().toISOString())
      return sessionId
    },

    appendMessage(group, author, text) {
      assertName(group, 'group')
      if (typeof author !== 'string' || author === '') throw new Error('author must be a non-empty string')
      if (typeof text !== 'string' || text.trim() === '') throw new Error('text must be a non-empty string')
      const createdAt = new Date().toISOString()
      insertMessage.run(group, author, text, createdAt)
      return { group, author, text, createdAt }
    },

    recentMessages(group, limit = 10) {
      assertName(group, 'group')
      const n = Math.max(1, Math.trunc(limit) || 10)
      return readMessages.all(group, n).reverse()
    },

    listGroups() {
      return readGroups.all().map((row) => row.name)
    },

    close() {
      db.close()
    },
  }
}
