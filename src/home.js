import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, resolve } from 'node:path'

/**
 * Resolve FX_HOME the way the fx CLI does.
 *
 * - FX_HOME set: use it, and refuse a relative path, "/", or the home folder.
 * - FX_HOME unset or blank: use ~/.fx.
 *
 * An absolute path is required, so a typo cannot make the app write into the
 * repository. libfx does not read FX_HOME by itself, so prepareFxHome() also
 * points FX_SESSIONS_DIR at <FX_HOME>/sessions before any agent is created.
 */
export function resolveFxHome(options = {}) {
  const env = options.env ?? process.env
  const home = resolve(options.home ?? homedir())
  const raw = typeof env.FX_HOME === 'string' ? env.FX_HOME.trim() : ''

  if (raw === '') return join(home, '.fx')

  if (!isAbsolute(raw)) {
    throw new Error(`FX_HOME must be an absolute path, got "${raw}"`)
  }
  const folder = resolve(raw)
  if (parse(folder).root === folder) {
    throw new Error(`FX_HOME cannot be the root folder "${folder}"`)
  }
  if (folder === home) {
    throw new Error(`FX_HOME cannot be the home folder "${folder}"`)
  }
  return folder
}

/** Create FX_HOME and its sessions folder, and set FX_SESSIONS_DIR once. */
export function prepareFxHome(options = {}) {
  const env = options.env ?? process.env
  const home = resolveFxHome({ env, home: options.home })
  mkdirSync(home, { recursive: true })

  const configured = typeof env.FX_SESSIONS_DIR === 'string' ? env.FX_SESSIONS_DIR.trim() : ''
  const sessions = configured === '' ? join(home, 'sessions') : resolve(configured)
  if (configured === '') env.FX_SESSIONS_DIR = sessions
  mkdirSync(sessions, { recursive: true })

  return { home, sessions }
}
