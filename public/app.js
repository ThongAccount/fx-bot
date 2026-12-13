// The page for the bot team. Plain DOM, no framework and no build step.
// It reads the same data as the REPL through /api and shows each bot reply as
// soon as that bot finishes, over a server-sent-event stream.

const PALETTE = [
  '#4e63e8',
  '#e2763f',
  '#2f9e8f',
  '#9a63e0',
  '#d4527a',
  '#b8872b',
  '#3f8fdb',
  '#6f7d8c',
  '#c2593f',
  '#3f9e5a',
  '#8a6f4c',
  '#b04fa0',
]
const MENTION = /^@([a-z0-9][a-z0-9_-]{0,31})\s+/i

const $ = (id) => document.getElementById(id)
const list = $('messages')
const input = $('input')
const state = { bots: [], groups: [], active: null, busy: false, pending: null }

function colorFor(name) {
  // FNV-1a, so the same name always gets the same colour in every view.
  let hash = 2166136261
  for (const char of String(name)) {
    hash ^= char.codePointAt(0)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return PALETTE[hash % PALETTE.length]
}

function avatar(name, tag = 'span') {
  const el = document.createElement(tag)
  el.className = 'av'
  el.style.background = colorFor(name)
  el.textContent = (String(name)[0] || '?').toUpperCase()
  el.title = name
  if (tag === 'button') el.type = 'button'
  return el
}

function groupByName(name) {
  return state.groups.find((group) => group.name === name) ?? null
}

function timeLabel(iso) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (sameDay) return `Today ${time}`
  return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`
}

function dayKey(iso) {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toDateString()
}

function toast(text) {
  const el = $('toast')
  el.textContent = text
  el.hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => {
    el.hidden = true
  }, 2800)
}

async function api(path, options) {
  const response = await fetch(path, options)
  let body = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`)
  return body
}

function scrollDown() {
  list.scrollTop = list.scrollHeight
}

function nearBottom() {
  return list.scrollHeight - list.scrollTop - list.clientHeight < 140
}

/* Rail and header */

function renderRail() {
  const rail = $('railGroups')
  rail.replaceChildren()
  for (const group of state.groups) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `rail-btn${state.active?.name === group.name ? ' active' : ''}`
    button.title = `${group.name} · ${group.replyMode} · ${group.members.length} bots`
    button.append(avatar(group.name))
    if (group.unread > 0) {
      const badge = document.createElement('span')
      badge.className = 'badge'
      badge.textContent = group.unread > 99 ? '99+' : String(group.unread)
      button.append(badge)
    }
    button.addEventListener('click', () => selectGroup(group.name))
    rail.append(button)
  }
}

function renderHead() {
  const group = state.active
  $('groupName').textContent = group ? group.name : 'fx-bot'
  const holders = $('headAvatars')
  holders.replaceChildren()
  if (group) {
    for (const member of group.members) {
      const button = avatar(member.name, 'button')
      button.setAttribute('aria-label', `Open ${member.name}`)
      button.addEventListener('click', () => openPanel(member.name))
      holders.append(button)
    }
  }
  const chip = $('modeChip')
  chip.textContent = group ? `reply: ${group.replyMode}` : ''
  chip.disabled = !group
  input.placeholder = group ? `Message ${group.name}` : 'Message the group'
}

/* Log */

function botRow(entry) {
  const row = document.createElement('div')
  row.className = 'row bot'
  row.dataset.bot = entry.author
  row.append(avatar(entry.author))

  const body = document.createElement('div')
  body.className = 'bot-body'

  const name = document.createElement('button')
  name.type = 'button'
  name.className = 'bot-name'
  name.style.color = colorFor(entry.author)
  name.textContent = entry.author
  name.addEventListener('click', () => openPanel(entry.author))
  body.append(name)

  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  bubble.textContent = entry.text
  body.append(bubble)
  row.append(body)
  return row
}

function toolList(calls) {
  const ul = document.createElement('ul')
  ul.className = 'tools'
  for (const call of calls) {
    const li = document.createElement('li')
    if (!call.ok) li.className = 'refused'
    const arrow = document.createElement('span')
    arrow.className = 'arrow'
    arrow.textContent = ' → '
    li.append(`called ${call.name}(${call.args})`)
    li.append(arrow, call.ok ? 'ok' : 'refused')
    ul.append(li)
  }
  return ul
}

function renderLog() {
  const group = state.active
  list.replaceChildren()
  if (!group) {
    const empty = document.createElement('p')
    empty.className = 'empty'
    empty.textContent = 'No groups yet. Create one in the REPL: :newgroup <name>.'
    list.append(empty)
    return
  }
  if (state.log.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'empty'
    empty.textContent = `No messages in ${group.name} yet. Say hello.`
    list.append(empty)
    return
  }

  let day = ''
  let pending = new Map()
  for (const entry of state.log) {
    const key = dayKey(entry.at)
    if (key !== '' && key !== day) {
      day = key
      const divider = document.createElement('div')
      divider.className = 'day'
      const span = document.createElement('span')
      span.textContent = timeLabel(entry.at)
      divider.append(span)
      list.append(divider)
    }

    if (entry.kind === 'tool') {
      const calls = pending.get(entry.author) ?? []
      calls.push(entry)
      pending.set(entry.author, calls)
      continue
    }

    if (entry.author === 'you') {
      const row = document.createElement('div')
      row.className = 'row user'
      const bubble = document.createElement('div')
      bubble.className = 'bubble'
      bubble.textContent = entry.text
      row.append(bubble)
      list.append(row)
      continue
    }

    const row = botRow(entry)
    const calls = pending.get(entry.author)
    if (calls && calls.length > 0) {
      row.lastElementChild.append(toolList(calls))
      pending.delete(entry.author)
    }
    list.append(row)
  }

  for (const [bot, calls] of pending) {
    const row = botRow({ author: bot, text: '' })
    row.lastElementChild.append(toolList(calls))
    list.append(row)
  }
}

function typingRow(bot) {
  const row = document.createElement('div')
  row.className = 'row bot typing'
  row.dataset.typing = bot
  row.append(avatar(bot))
  const body = document.createElement('div')
  body.className = 'bot-body'
  const name = document.createElement('span')
  name.className = 'bot-name'
  name.style.color = colorFor(bot)
  name.textContent = bot
  const bubble = document.createElement('div')
  bubble.className = 'bubble typing-text'
  bubble.textContent = `${bot} is thinking`
  body.append(name, bubble)
  row.append(body)
  return row
}

// The status text for one bot's turn, from a `status` event's bot entry:
// the same words the window shows — thinking, the tool it uses, waiting
// for the user's approval, or a plain failed line.
function statusText(entry) {
  if (!entry) return ''
  if (entry.waiting) return `${entry.botId} is waiting for your approval`
  if (entry.phase === 'stopped') return `${entry.botId} was stopped`
  if (entry.phase === 'error') return `${entry.botId} could not finish`
  if (entry.phase === 'tool' && entry.tool) return `${entry.botId} is using ${entry.tool}`
  return `${entry.botId} is thinking`
}

// Draw one `status` event: one row per bot still working (in chain mode
// only the bot whose turn it is, plus a hint that the rest follow), each
// row's text set to that bot's status. A row whose bot is no longer listed
// is removed, so a reply already taken away stays gone; an error row
// stays until the stream's `done` clears it (or the next send replaces
// the log). Rows are keyed by bot name, as before.
function showStatus(payload) {
  const bots = Array.isArray(payload.bots) ? payload.bots : []
  const working = payload.mode === 'chain' ? bots.slice(0, 1) : bots
  const shown = new Set(working.map((entry) => entry.botId))
  for (const row of list.querySelectorAll('[data-typing]')) {
    if (!shown.has(row.dataset.typing)) row.remove()
  }
  for (const entry of working) {
    let row = list.querySelector(`[data-typing="${CSS.escape(entry.botId)}"]`)
    if (!row) {
      row = typingRow(entry.botId)
      list.append(row)
    }
    const bubble = row.querySelector('.typing-text')
    if (bubble) bubble.textContent = statusText(entry)
    row.dataset.failed = entry.phase === 'error' ? 'true' : ''
  }
  if (payload.mode === 'chain') {
    // `next` lists the targets still to answer, the working one first.
    const follow = Math.max(0, (Array.isArray(payload.next) ? payload.next.length : bots.length) - 1)
    const first = working[0]
    if (first && follow > 0) {
      const row = list.querySelector(`[data-typing="${CSS.escape(first.botId)}"]`)
      const bubble = row?.querySelector('.typing-text')
      if (bubble) bubble.textContent = `${statusText(first)} · and ${follow} more follow`
    }
  }
  scrollDown()
}

function clearTyping() {
  for (const row of list.querySelectorAll('[data-typing]')) row.remove()
}

async function loadMessages() {
  const group = state.active
  if (!group) {
    renderLog()
    return
  }
  try {
    const log = await api(`/api/groups/${encodeURIComponent(group.name)}/messages?limit=60`)
    if (state.active?.name !== group.name) return
    state.log = log.messages
    renderLog()
    scrollDown()
  } catch (error) {
    toast(error.message)
  }
}

async function refreshState() {
  const next = await api('/api/state')
  state.bots = next.bots
  state.groups = next.groups
  if (state.active) state.active = groupByName(state.active.name)
  renderRail()
  renderHead()
}

async function selectGroup(name) {
  const group = groupByName(name)
  if (!group) return
  state.active = group
  state.pending = null
  $('confirmBar').hidden = true
  closePanel()
  renderRail()
  renderHead()
  await loadMessages()
}

/* Right panel */

function section(title, build) {
  const wrap = document.createElement('section')
  wrap.className = 'section'
  const head = document.createElement('h3')
  head.textContent = title
  wrap.append(head, build())
  return wrap
}

function renderPanel(bot, group) {
  const body = $('panelBody')
  body.replaceChildren()

  const hero = document.createElement('div')
  hero.className = 'panel-hero'
  hero.append(avatar(bot.name))
  const name = document.createElement('h2')
  name.textContent = bot.name
  hero.append(name)
  const role = document.createElement('span')
  role.className = 'role'
  const isAdmin = group?.adminBot === bot.name
  role.textContent = isAdmin ? 'Admin' : 'Member'
  hero.append(role)
  body.append(hero)

  body.append(
    section('Model', () => {
      const value = document.createElement('div')
      value.className = 'value'
      const strong = document.createElement('strong')
      strong.textContent = bot.model
      const source = document.createElement('span')
      source.textContent = bot.modelSource === 'own' ? 'own model' : 'from FX_MODEL'
      value.append(strong, source)
      return value
    }),
  )

  body.append(
    section('Groups', () => {
      if (bot.groups.length === 0) {
        const none = document.createElement('p')
        none.className = 'muted'
        none.textContent = 'No groups yet.'
        return none
      }
      const chips = document.createElement('div')
      chips.className = 'chips'
      for (const groupName of bot.groups) {
        const chip = document.createElement('span')
        chip.className = 'chip'
        chip.textContent = groupName
        chips.append(chip)
      }
      return chips
    }),
  )

  body.append(
    section('Notes', () => {
      if (bot.notes.length === 0) {
        const none = document.createElement('p')
        none.className = 'muted'
        none.textContent = 'No notes yet.'
        return none
      }
      const notes = document.createElement('div')
      notes.className = 'notes'
      for (const note of bot.notes) {
        const card = document.createElement('div')
        card.className = 'note'
        card.append(note.text)
        const where = document.createElement('span')
        where.className = 'where'
        where.textContent = note.group ? `shared with ${note.group}` : 'private'
        card.append(where)
        notes.append(card)
      }
      return notes
    }),
  )
}

async function openPanel(name) {
  try {
    const bot = await api(`/api/bots/${encodeURIComponent(name)}`)
    renderPanel(bot, state.active)
    $('panel').hidden = false
  } catch (error) {
    toast(error.message)
  }
}

function closePanel() {
  $('panel').hidden = true
  $('panelBody').replaceChildren()
}

/* Sending */

function targetsFor(group, bot) {
  if (bot) return [bot]
  const names = group.members.map((member) => member.name)
  if (group.replyMode === 'chain') return names
  if (group.replyMode === 'all') {
    return [group.adminBot, ...names.filter((name) => name !== group.adminBot)]
  }
  return [group.adminBot]
}

function parseText(raw, group) {
  const match = raw.match(MENTION)
  if (match) {
    const name = match[1]
    if (group.members.some((member) => member.name.toLowerCase() === name.toLowerCase())) {
      const found = group.members.find((member) => member.name.toLowerCase() === name.toLowerCase())
      return { text: raw.slice(match[0].length).trim(), bot: found.name }
    }
  }
  return { text: raw, bot: null }
}

function appendUser(text) {
  const row = document.createElement('div')
  row.className = 'row user'
  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  bubble.textContent = text
  row.append(bubble)
  list.append(row)
  scrollDown()
}

function appendReply(bot, text, error) {
  if (text.trim() === '' && !error) return
  const row = botRow({ author: bot, text: error ? `[turn error: ${error}]` : text })
  list.append(row)
  scrollDown()
}

async function stream(response, onEvent) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let cut
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, cut)
      buffer = buffer.slice(cut + 2)
      let event = 'message'
      let data = ''
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data += line.slice(5).trim()
      }
      if (data === '') continue
      try {
        onEvent(event, JSON.parse(data))
      } catch {
        // A bad frame is skipped; the next event still lands.
      }
    }
  }
}

async function send(text, bot) {
  const group = state.active
  if (!group || state.busy) return
  state.busy = true
  $('confirmBar').hidden = true
  input.value = ''
  const targets = targetsFor(group, bot)
  appendUser(text)
  for (const name of targets) list.append(typingRow(name))
  scrollDown()

  try {
    const response = await fetch(`/api/groups/${encodeURIComponent(group.name)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bot ? { text, bot } : { text }),
    })
    if (!response.ok) {
      let body = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      throw new Error(body?.error ?? `HTTP ${response.status}`)
    }
    await stream(response, (event, payload) => {
      if (event === 'status') {
        showStatus(payload)
        return
      }
      if (event === 'done') {
        // A failed turn's line stays until the reload below replaces the
        // log with the stored rows; every other row is already gone.
        for (const row of list.querySelectorAll('[data-typing]:not([data-failed="true"])')) row.remove()
        return
      }
      if (event !== 'reply') return
      list.querySelector(`[data-typing="${CSS.escape(payload.bot)}"]`)?.remove()
      if (payload.skipped) return
      appendReply(payload.bot, payload.text ?? '', payload.error)
      // The next bot's turn starts now; its row reappears from the next
      // status (or the reload below if the turn ends at once).
    })
  } catch (error) {
    toast(error.message)
  } finally {
    state.busy = false
    // A failed turn's status row is replaced by the reloaded log too (the
    // stored error reply names it); clear whatever is left so no line
    // hangs past this send.
    clearTyping()
    await loadMessages()
    try {
      await refreshState()
    } catch {
      // The next action refreshes it again.
    }
    input.focus()
  }
}

/* Events */

$('composer').addEventListener('submit', (event) => {
  event.preventDefault()
  const group = state.active
  if (!group || state.busy) return
  const raw = input.value.trim()
  if (raw === '') return
  const { text, bot } = parseText(raw, group)
  if (text === '') return
  const targets = targetsFor(group, bot)
  if (!bot && group.replyMode === 'all' && targets.length > 1) {
    state.pending = { text, bot: null }
    $('confirmText').textContent = `This calls ${targets.length} bots. Send?`
    $('confirmBar').hidden = false
    $('confirmSend').focus()
    return
  }
  void send(text, bot)
})

$('confirmSend').addEventListener('click', () => {
  const pending = state.pending
  if (!pending) return
  state.pending = null
  void send(pending.text, pending.bot)
})

$('confirmCancel').addEventListener('click', () => {
  state.pending = null
  $('confirmBar').hidden = true
  input.focus()
})

$('modeChip').addEventListener('click', async () => {
  const group = state.active
  if (!group) return
  const mode = group.replyMode === 'all' ? 'admin' : 'all'
  try {
    const updated = await api(`/api/groups/${encodeURIComponent(group.name)}/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode }),
    })
    if (state.active) state.active.replyMode = updated.replyMode
    renderHead()
    toast(`${group.name} now answers with reply mode ${updated.replyMode}.`)
  } catch (error) {
    toast(error.message)
  }
})

$('panelClose').addEventListener('click', closePanel)

$('newGroup').addEventListener('click', () => {
  toast('New groups stay in the REPL for now: :newgroup <name>.')
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closePanel()
})

async function boot() {
  try {
    const next = await api('/api/state')
    state.bots = next.bots
    state.groups = next.groups
    renderRail()
    if (state.groups.length > 0) await selectGroup(state.groups[0].name)
    else renderHead()
    input.focus()
  } catch (error) {
    toast(`Could not load the team: ${error.message}`)
  }
}

void boot()
