// The Settings screen data: one read-only view built from the same values
// the app reads at start-up, so the screen never shows a guess.
//
// - default model: FX_MODEL (see src/team.js). When it is empty a bot with
//   no model of its own follows the built-in default there.
// - data folder: FX_HOME (see src/home.js). Sessions folder: the FX_SESSIONS_DIR
//   that prepareFxHome() set, or <FX_HOME>/sessions. Workspace folder:
//   FX_WORK_DIR, or <FX_HOME>/bot/workspace (see src/workdir.js).
// - web address: --host, then FX_WEB_HOST, then loopback (see src/webhost.js);
//   port from FX_WEB_PORT, else 3000 (see src/web.js). When the host takes
//   every interface, the LAN address of this machine is included.
// - versions: fx-bot and libfx from their package.json files.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveFxHome } from './home.js'
import { resolveWorkDir } from './workdir.js'
import { resolveWebHost, isWildcardHost, primaryLanAddress, hostForUrl } from './webhost.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function packageVersion(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return typeof value.version === 'string' && value.version !== '' ? value.version : null
  } catch {
    return null
  }
}

export function settingsView({ env = process.env, argv = process.argv.slice(2), home = null, fxHome = null, sessionsDir = null, workDir = null, host = null, hostSource = null, port = null, lanAddress = undefined, appVersion = undefined, libfxVersion = undefined } = {}) {
  const folder = fxHome ?? resolveFxHome({ env, home: home ?? undefined })
  const sessions = sessionsDir ?? (typeof env.FX_SESSIONS_DIR === 'string' && env.FX_SESSIONS_DIR.trim() !== '' ? env.FX_SESSIONS_DIR.trim() : join(folder, 'sessions'))
  const workspace = workDir ?? resolveWorkDir({ env, fxHome: folder })
  const resolved = host === null ? resolveWebHost({ argv, env }) : { host, source: hostSource ?? 'default' }
  const asked = Number.parseInt(env.FX_WEB_PORT ?? '', 10)
  const listenPort = Number.isInteger(port) && port > 0 && port < 65536 ? port : (Number.isInteger(asked) && asked > 0 && asked < 65536 ? asked : 3000)
  const lan = isWildcardHost(resolved.host) ? (lanAddress === undefined ? primaryLanAddress() : lanAddress) : null
  const model = typeof env.FX_MODEL === 'string' ? env.FX_MODEL.trim() : ''
  return {
    defaultModel: model === '' ? null : model,
    defaultModelNote: model === '' ? 'FX_MODEL is empty, so a bot with no model of its own follows the group default.' : null,
    dataDir: folder,
    sessionsDir: sessions,
    workspaceDir: workspace,
    webHost: resolved.host,
    webHostSource: resolved.source,
    webPort: listenPort,
    webUrl: `http://${hostForUrl(resolved.host)}:${listenPort}`,
    lanUrl: lan ? `http://${hostForUrl(lan)}:${listenPort}` : null,
    appVersion: appVersion === undefined ? packageVersion(join(ROOT, 'package.json')) : appVersion,
    libfxVersion: libfxVersion === undefined ? packageVersion(join(ROOT, 'node_modules', 'libfx', 'package.json')) : libfxVersion,
  }
}
