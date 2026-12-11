import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path'

/**
 * Resolve FX_WORK_DIR, the one folder the file tools may touch.
 *
 * - FX_WORK_DIR set: use it. It must be absolute, and not "/" or the home
 *   folder, the same rules as FX_HOME.
 * - FX_WORK_DIR unset or blank: use <FX_HOME>/bot/workspace.
 */
export function resolveWorkDir(options = {}) {
  const env = options.env ?? process.env
  const homeDir = resolve(options.homeDir ?? homedir())
  const fxHome = options.fxHome
  if (typeof fxHome !== 'string' || !isAbsolute(fxHome)) {
    throw new Error('fxHome must be an absolute path')
  }

  const raw = typeof env.FX_WORK_DIR === 'string' ? env.FX_WORK_DIR.trim() : ''
  if (raw === '') return join(resolve(fxHome), 'bot', 'workspace')

  if (!isAbsolute(raw)) {
    throw new Error(`FX_WORK_DIR must be an absolute path, got "${raw}"`)
  }
  const folder = resolve(raw)
  if (parse(folder).root === folder) {
    throw new Error(`FX_WORK_DIR cannot be the root folder "${folder}"`)
  }
  if (folder === homeDir) {
    throw new Error(`FX_WORK_DIR cannot be the home folder "${folder}"`)
  }
  return folder
}

/** Create the workspace folder. Call it once at startup, before any agent. */
export function prepareWorkDir(options = {}) {
  const dir = resolveWorkDir(options)
  mkdirSync(dir, { recursive: true })
  return dir
}

function isInside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Real path of the closest existing ancestor, with the missing tail added. */
function realTarget(target) {
  let current = target
  const tail = []
  for (;;) {
    try {
      const real = realpathSync(current)
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      const parent = dirname(current)
      if (parent === current) return current
      tail.push(basename(current))
      current = parent
    }
  }
}

/**
 * Turn a tool's `path` into an absolute path inside `root`, or refuse.
 *
 * One clear error per refusal. The checks run before any file is touched, and
 * the symlink check runs on the real path, so a link inside the workspace
 * cannot point the read or the write outside it.
 */
export function resolveInside(root, raw, options = {}) {
  const allowRoot = options.allowRoot === true
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('path must be a non-empty string')
  }
  const text = raw.trim()
  if (text.includes('\0')) {
    throw new Error('path must not contain a null byte')
  }
  if (isAbsolute(text)) {
    throw new Error(`path must be relative to the workspace, got "${text}"`)
  }
  if (text.split(/[\\/]+/).includes('..')) {
    throw new Error(`path must not contain "..", got "${text}"`)
  }

  const full = resolve(root, text)
  if (!isInside(root, full)) {
    throw new Error(`path "${text}" is outside the workspace`)
  }
  if (!allowRoot && full === resolve(root)) {
    throw new Error(`path must name a file inside the workspace, got "${text}"`)
  }

  let realRoot
  try {
    realRoot = realpathSync(root)
  } catch {
    realRoot = root
  }
  const real = realTarget(full)
  if (!isInside(realRoot, real)) {
    throw new Error(`path "${text}" points outside the workspace through a symlink`)
  }
  return full
}
