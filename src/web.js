// One narrow GET for the bots: http and https only, a short timeout, a small
// body, and no private or link-local address, before or after a redirect.
// There is no POST, no headers from the model, and no proxy setting.

import { lookup } from 'node:dns/promises'

const MAX_BODY_BYTES = 16 * 1024
const TIMEOUT_MS = 10_000
const MAX_REDIRECTS = 5
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308])

/**
 * Read the inet_aton forms: 127.0.0.1, 127.1, 2130706433, 0x7f.0.0.1 and
 * 0177.0.0.1 all mean 127.0.0.1, so a private address cannot hide in them.
 * Returns four octets, or null when the host is not an IPv4 number.
 */
export function parseIPv4(host) {
  if (typeof host !== 'string' || host === '') return null
  const parts = host.split('.')
  if (parts.length > 4) return null
  const numbers = []
  for (const part of parts) {
    if (part === '') return null
    let value
    if (/^0x[0-9a-f]+$/i.test(part)) value = Number.parseInt(part.slice(2), 16)
    else if (/^0[0-7]+$/.test(part)) value = Number.parseInt(part.slice(1), 8)
    else if (/^\d+$/.test(part)) value = Number.parseInt(part, 10)
    else return null
    if (!Number.isSafeInteger(value) || value < 0) return null
    numbers.push(value)
  }
  const last = numbers.pop()
  if (numbers.some((n) => n > 255)) return null
  const room = 256 ** (4 - numbers.length)
  if (last >= room) return null
  let value = last
  for (let i = 0; i < numbers.length; i += 1) value += numbers[i] * 256 ** (3 - i)
  return [
    Math.floor(value / 2 ** 24) % 256,
    Math.floor(value / 2 ** 16) % 256,
    Math.floor(value / 2 ** 8) % 256,
    value % 256,
  ]
}

function isPrivateIPv4([a, b]) {
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 169 && b === 254) return true // link-local
  return false
}

/** True when the host is localhost or a private, loopback or link-local IP. */
export function isBlockedHost(hostname) {
  if (typeof hostname !== 'string') return true
  const host = hostname.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  if (host === '') return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true

  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true
    if (/^fe[89ab]/.test(host)) return true // fe80::/10, link-local
    const mapped = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)
    if (mapped) return isBlockedHost(mapped[1])
    return false
  }

  const octets = parseIPv4(host)
  return octets ? isPrivateIPv4(octets) : false
}

/** A literal IP needs no lookup; anything else might still resolve to a private one. */
function isLiteralAddress(host) {
  return host.includes(':') || parseIPv4(host) !== null
}

/**
 * Refuse a local or private host, by literal address or by DNS answer. Every
 * answer must be public, so a name with one private record is refused.
 */
export async function assertPublicHost(hostname, options = {}) {
  const lookupImpl = options.lookupImpl ?? lookup
  if (isBlockedHost(hostname)) {
    const host = String(hostname).trim()
    throw new Error(`url host "${host}" is local or private, so it is refused`)
  }
  const host = String(hostname).trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  if (isLiteralAddress(host)) return

  let addresses
  try {
    addresses = await lookupImpl(host, { all: true, verbatim: true })
  } catch {
    throw new Error(`could not look up the address of "${host}"`)
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`could not look up the address of "${host}"`)
  }
  for (const entry of addresses) {
    const address = typeof entry === 'string' ? entry : entry?.address
    if (isBlockedHost(address)) {
      throw new Error(`url host "${host}" resolves to a local or private address`)
    }
  }
}

async function checkUrl(url, lookupImpl) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`url must use http or https, got "${url.protocol}"`)
  }
  await assertPublicHost(url.hostname, { lookupImpl })
}

/** Strip tags and scripts, and turn the usual entities into characters. */
export function htmlToText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Read at most `limit` bytes of a response body. */
export async function readCapped(response, limit = MAX_BODY_BYTES) {
  if (!response.body) return { buffer: Buffer.alloc(0), truncated: false }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  let truncated = false
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      if (size + chunk.length <= limit) {
        chunks.push(chunk)
        size += chunk.length
        continue
      }
      chunks.push(chunk.subarray(0, limit - size))
      size = limit
      truncated = true
      await reader.cancel()
      break
    }
  } finally {
    reader.releaseLock?.()
  }
  return { buffer: Buffer.concat(chunks), truncated }
}

/**
 * GET one public address. Each redirect hop is checked again, so a public URL
 * cannot bounce the app to localhost or to a private address.
 */
export async function fetchPublic(raw, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const lookupImpl = options.lookupImpl
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS

  let url
  try {
    url = new URL(String(raw ?? '').trim())
  } catch {
    throw new Error('url must be an absolute http or https address')
  }

  const signal = AbortSignal.timeout(timeoutMs)
  let current = url
  for (let hop = 0; ; hop += 1) {
    await checkUrl(current, lookupImpl)
    const response = await fetchImpl(current, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: { 'user-agent': 'fx-bot/0.0.1' },
    })

    if (!REDIRECT_CODES.has(response.status)) return { response, url: current }

    const location = response.headers.get('location')
    await response.body?.cancel?.()
    if (!location) throw new Error(`redirect ${response.status} without a location`)
    if (hop >= maxRedirects) throw new Error(`more than ${maxRedirects} redirects`)
    current = new URL(location, current)
  }
}
