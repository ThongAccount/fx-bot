// Local stand-in for the tool-argument view the vendored DS-Bot interface expects.
// It keeps a partial JSON text and answers `text`/`value`/`keys` lookups for the
// first-level keys, even while the text is still incomplete.
const EMPTY_VALUE = Object.freeze({})

function topLevelObject(text) {
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : EMPTY_VALUE
  } catch {
    return undefined
  }
}

function readKey(text, key) {
  const parsed = topLevelObject(text)
  if (parsed !== undefined) return parsed[key]
  // Incomplete JSON: cut the key's value out of the raw text.
  const needle = `"${key}"`
  const at = text.indexOf(needle)
  if (at < 0) return undefined
  const colon = text.indexOf(':', at + needle.length)
  if (colon < 0) return undefined
  let i = colon + 1
  while (i < text.length && /\s/.test(text[i])) i += 1
  if (text[i] === '"') {
    const end = text.indexOf('"', i + 1)
    return end < 0 ? text.slice(i + 1) : text.slice(i + 1, end)
  }
  const rest = text.slice(i)
  const stop = rest.search(/[,}\]]/)
  const raw = (stop < 0 ? rest : rest.slice(0, stop)).trim()
  if (raw === '') return undefined
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw === 'null') return null
  const num = Number(raw)
  return Number.isNaN(num) ? raw : num
}

export class PartialArguments {
  constructor(text = '') {
    this.text = text
  }

  append(text) {
    this.text += text
    return this
  }

  keys() {
    const parsed = topLevelObject(this.text)
    if (parsed !== undefined) return Object.keys(parsed)
    const keys = []
    const re = /"([^"\\]+)"\s*:/g
    let match
    while ((match = re.exec(this.text)) !== null) if (!keys.includes(match[1])) keys.push(match[1])
    return keys
  }

  text(key) {
    const value = readKey(this.text, key)
    if (typeof value === 'string') return value
    if (value === undefined) return undefined
    try { return JSON.stringify(value) } catch { return String(value) }
  }

  textPrefix(key, max) {
    const value = this.text(key)
    if (typeof value !== 'string') return value
    return value.length > max ? value.slice(0, max) : value
  }

  value(key) {
    return readKey(this.text, key)
  }

  static fromText(text) {
    return new PartialArguments(typeof text === 'string' ? text : '')
  }

  static fromObject(object) {
    try { return new PartialArguments(JSON.stringify(object ?? {})) } catch { return new PartialArguments('') }
  }
}

PartialArguments.EMPTY = new PartialArguments('')
