import { local } from 'libfx/durable-local'

/**
 * The one seam for session storage.
 *
 * Today: libfx `local()` keeps sessions in files under FX_SESSIONS_DIR, which
 * prepareFxHome() sets to <FX_HOME>/sessions.
 * Later: swap the body for a Postgres Workflow World and nothing else changes.
 *
 *   import { world } from 'libfx/durable-world'
 *   import { createWorld } from '@workflow/world-postgres'
 *   const sessions = createWorld({ connectionString: process.env.DATABASE_URL })
 *   await sessions.start()
 *   return world(sessions, { name: 'postgres' })
 */
export function openDurability() {
  const dir = process.env.FX_SESSIONS_DIR?.trim()
  if (!dir) {
    throw new Error('FX_SESSIONS_DIR is not set. prepareFxHome() sets it from FX_HOME.')
  }
  return local({ dir })
}
