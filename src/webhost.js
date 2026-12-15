// The address the web server listens on: `--host` on the command line, then
// the FX_WEB_HOST variable, then a default. The flag is read only here, so
// the REPL (src/index.js) ignores it and the web entry (src/web.js) gets one
// checked value. A bad value is one clear line, never a stack trace.

import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

export const DEFAULT_WEB_HOST = '127.0.0.1'

export class WebHostError extends Error {
  constructor(message) {
    super(message)
    this.name = 'WebHostError'
  }
}

/**
 * One host value, checked. A value is 'localhost', an IPv4 address, or an
 * IPv6 address (brackets around it are dropped). Anything else is refused
 * with a line that says what to give instead. `source` names where the
 * value came from, so the line can say it back.
 */
export function cleanWebHost(value, source) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new WebHostError(`invalid web host from ${source}: give an IPv4 or IPv6 address, localhost, or 0.0.0.0`)
  }
  let host = value.trim()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1).trim()
  if (host === '') {
    throw new WebHostError(`invalid web host from ${source}: give an IPv4 or IPv6 address, localhost, or 0.0.0.0`)
  }
  if (host.toLowerCase() === 'localhost') return '127.0.0.1'
  if (isIP(host) !== 0) return host
  throw new WebHostError(
    `invalid web host "${value.trim()}" from ${source}: give an IPv4 or IPv6 address, localhost, or 0.0.0.0`,
  )
}

/**
 * The `--host` value in an argv list, or null when the flag is not there.
 * Both `--host 0.0.0.0` and `--host=0.0.0.0` work; the last one wins.
 * `--host` with no value after it is an error, not null.
 */
export function hostFromArgv(argv) {
  const list = Array.isArray(argv) ? argv : []
  let found = null
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i]
    if (typeof arg !== 'string') continue
    if (arg === '--host') {
      const next = list[i + 1]
      if (typeof next !== 'string' || next.trim() === '' || next.startsWith('--')) {
        throw new WebHostError('invalid web host from --host: give a value, for example --host 0.0.0.0')
      }
      found = next
      i += 1
    } else if (arg.startsWith('--host=')) {
      found = arg.slice('--host='.length)
    }
  }
  return found
}

/**
 * The listen address: `--host` first, then FX_WEB_HOST, then the loopback
 * default. Returns { host, source }; source is '--host', 'FX_WEB_HOST' or
 * 'default'. Throws WebHostError with a clear line on a bad value.
 */
export function resolveWebHost({ argv = [], env = {} } = {}) {
  const fromFlag = hostFromArgv(argv)
  if (fromFlag !== null) return { host: cleanWebHost(fromFlag, '--host'), source: '--host' }
  const fromEnv = env && typeof env.FX_WEB_HOST === 'string' ? env.FX_WEB_HOST : ''
  if (fromEnv.trim() !== '') return { host: cleanWebHost(fromEnv, 'FX_WEB_HOST'), source: 'FX_WEB_HOST' }
  return { host: DEFAULT_WEB_HOST, source: 'default' }
}

/** True when the address takes every interface, so the LAN address is worth printing. */
export function isWildcardHost(host) {
  return host === '0.0.0.0' || host === '::'
}

/** The first IPv4 address of this machine that is not loopback, or null. */
export function primaryLanAddress(interfaces = networkInterfaces()) {
  for (const list of Object.values(interfaces ?? {})) {
    for (const entry of list ?? []) {
      if (entry && entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return null
}

/** One address in a URL: IPv6 keeps its brackets, IPv4 does not need them. */
export function hostForUrl(host) {
  return host.includes(':') ? `[${host}]` : host
}

/**
 * The lines to print at start-up: the address the server actually listens
 * on, and, for a wildcard address, the LAN address of this machine too.
 * `address` is the address() of the bound server; `lanAddress` is injectable
 * for tests.
 */
export function startupLines({ address, host, port, lanAddress = primaryLanAddress() } = {}) {
  const onHost = typeof address === 'string' && address !== '' ? address : host
  const onPort = Number.isInteger(port) && port > 0 ? port : 3000
  const lines = [`fx-bot web on http://${hostForUrl(onHost)}:${onPort}`]
  if (isWildcardHost(onHost) && lanAddress) {
    lines.push(`fx-bot web on your network: http://${hostForUrl(lanAddress)}:${onPort}`)
  }
  return lines
}
