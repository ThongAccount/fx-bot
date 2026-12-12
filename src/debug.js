// Debug output for one local run. Set FX_DEBUG=1 to turn it on.
// Everything goes to stderr, so a normal run prints the same on stdout.
// With FX_DEBUG unset every function here returns before it writes.

const KEY_FIELDS = ['apiKey', 'api_key', 'key', 'authorization', 'Authorization']
const MAX_BODY_CHARS = 6000

let lastRequestInfo = null

export function isDebug(env = process.env) {
  return env.FX_DEBUG === '1'
}

function write(options, line) {
  if (!isDebug(options.env)) return
  const sink = options.write ?? ((text) => process.stderr.write(text))
  sink(`[debug] ${line}\n`)
}

/** Copy the body without secrets, and cut tool schemas to their names. */
export function sanitizeBody(body) {
  let copy
  try {
    copy = JSON.parse(JSON.stringify(body))
  } catch {
    return String(body)
  }
  for (const field of KEY_FIELDS) delete copy[field]
  if (Array.isArray(copy.tools)) {
    copy.tools = copy.tools.map((tool) => tool?.function?.name ?? tool?.name ?? 'unnamed')
  }
  return copy
}

/** Remember the model and stream value libfx used, for the "no tool call" line. */
export function rememberRequest(body) {
  if (!body || typeof body !== 'object') return
  lastRequestInfo = { model: body.model ?? '?', stream: body.stream }
}

export function lastRequest() {
  return lastRequestInfo
}

export function logRequest({ path, body }, options = {}) {
  if (!isDebug(options.env)) return
  const tools = Array.isArray(body?.tools) ? body.tools.length : 0
  const messages = Array.isArray(body?.messages) ? body.messages.length : 0
  write(
    options,
    `request POST ${path} model=${body?.model ?? '?'} stream=${body?.stream} tools=${tools} messages=${messages}`,
  )
  let text
  try {
    text = JSON.stringify(sanitizeBody(body))
  } catch {
    text = '<unprintable body>'
  }
  if (text.length > MAX_BODY_CHARS) {
    text = `${text.slice(0, MAX_BODY_CHARS)}…(+${text.length - MAX_BODY_CHARS} chars)`
  }
  write(options, `body ${text}`)
}

export function logEvent(type, detail = '', options = {}) {
  write(options, `event ${type}${detail ? ` ${detail}` : ''}`)
}

/**
 * One line for the streamed text of a turn instead of one line per token.
 * Counted in index.js, written once when the turn ends.
 */
export function logDeltaSummary({ text, reasoning } = {}, options = {}) {
  if ((text?.count ?? 0) > 0) write(options, `text_delta count=${text.count} chars=${text.chars}`)
  if ((reasoning?.count ?? 0) > 0) {
    write(options, `reasoning_delta count=${reasoning.count} chars=${reasoning.chars}`)
  }
}

export function logToolArguments(name, raw, options = {}) {
  let parsed = false
  try {
    JSON.parse(raw)
    parsed = true
  } catch {
    parsed = false
  }
  // Newlines become \n so each call stays on one line. The arguments keep
  // their text: they are not parsed and re-serialized.
  const shown = raw === '' ? '(empty)' : raw.replace(/\r?\n/g, '\\n')
  write(options, `tool args name=${name || 'unknown'} parsed=${parsed} raw=${shown}`)
  return parsed
}

export function logNoToolCall({ model, stream } = {}, options = {}) {
  write(options, `no tool call in this turn model=${model ?? '?'} stream=${stream}`)
}

/** True when the call was cut to `inputPreview` by libfx (over 64 KiB). */
export function toolInputMark(event) {
  return event?.input !== undefined ? 'parsed' : 'preview'
}

function handleChunk(json, calls) {
  for (const choice of json?.choices ?? []) {
    for (const call of choice?.delta?.tool_calls ?? []) {
      const index = call.index ?? 0
      const current = calls.get(index) ?? { name: '', arguments: '' }
      if (call.function?.name) current.name += call.function.name
      if (typeof call.function?.arguments === 'string') current.arguments += call.function.arguments
      calls.set(index, current)
    }
    for (const call of choice?.message?.tool_calls ?? []) {
      calls.set(call.index ?? 0, {
        name: call.function?.name ?? '',
        arguments: call.function?.arguments ?? '',
      })
    }
  }
}

/** Read one response branch and log every tool call it carries, raw. */
async function collectToolCalls(stream, options) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const calls = new Map()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let at
      while ((at = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, at).trim()
        buffer = buffer.slice(at + 1)
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '' || payload === '[DONE]') continue
        try {
          handleChunk(JSON.parse(payload), calls)
        } catch {
          // keep reading: the main branch reports a bad frame
        }
      }
    }
    if (calls.size === 0 && buffer.trim().startsWith('{')) {
      // A server that ignored `stream: true` answers with one JSON body.
      try {
        handleChunk(JSON.parse(buffer.trim()), calls)
      } catch {
        // not JSON either
      }
    }
  } catch {
    // the branch libfx reads reports the failure
  } finally {
    for (const call of calls.values()) logToolArguments(call.name, call.arguments, options)
  }
}

/**
 * A fetch that logs the outgoing request and the raw tool arguments the server
 * sent back. It reads one branch of the response body, so libfx sees the full,
 * unchanged stream on the other branch.
 */
export function createDebugFetch(inner = globalThis.fetch, options = {}) {
  return async function debugFetch(input, init) {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
    let path = href
    try {
      path = new URL(href).pathname
    } catch {
      // keep the raw address
    }

    // libfx sends the JSON body as a Buffer, so read strings and bytes alike.
    const raw = init?.body
    const text =
      typeof raw === 'string'
        ? raw
        : raw instanceof Uint8Array
          ? new TextDecoder().decode(raw)
          : raw instanceof ArrayBuffer
            ? new TextDecoder().decode(raw)
            : null
    let body
    if (text !== null) {
      try {
        body = JSON.parse(text)
      } catch {
        body = { unparsed: text.slice(0, 200) }
      }
    }

    const isChat = path.includes('chat/completions')
    if (isChat && body) {
      logRequest({ path, body }, options)
      rememberRequest(body)
    }

    const response = await inner(input, init)
    if (!isChat || !response.body || typeof response.body.tee !== 'function') return response

    const [mine, theirs] = response.body.tee()
    void collectToolCalls(mine, options)
    return new Response(theirs, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
}
