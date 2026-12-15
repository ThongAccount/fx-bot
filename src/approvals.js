// The one place a tool call waits for the user to say yes. The pending ask
// is a row in the store, so a reload still shows it and the turn still
// waits. The window and the REPL both answer from that same row: whichever
// answers first wins, and the other answer finds the row already decided.
// A bot never answers here; the only ways in are the window card and the
// REPL line. `onChanged` wakes the window so the card shows at once.

/** Short readable form of the arguments. */
export function approvalText(name, args) {
  let value = {}
  try { value = JSON.parse(args) } catch { /* keep the empty object */ }
  const cut = (text) => {
    const flat = String(text ?? '')
    return flat.length > 300 ? `${flat.slice(0, 299)}…` : flat
  }
  if (name === 'write_file') {
    const path = cut(value.path ?? '')
    const mode = value.mode === 'append' ? ' (append)' : ''
    return `${path}${mode}: ${cut(value.content ?? '')}`
  }
  if (name === 'remember') return cut(value.text ?? '')
  if (name === 'manage_bot') {
    const parts = [value.action, value.name].filter(Boolean)
    if (value.model !== undefined) parts.push(`model=${value.model ?? 'FX_MODEL'}`)
    if (value.instructions) parts.push(cut(value.instructions))
    return parts.join(' · ')
  }
  if (name === 'manage_group') {
    const parts = [value.action, value.group, value.bot, value.reply_mode].filter(Boolean)
    return parts.join(' · ')
  }
  return cut(args)
}

/**
 * `data` is the store. `wait(approval)` is the ask: in the web process it
 * waits for a window answer; in the REPL it waits for a typed yes. It
 * resolves true to allow, false to deny.
 */
export function createApprovals({ data, wait: givenWait = null, onChanged = () => {} }) {
  let wait = givenWait
  const waiting = new Map()
  const extraChanged = new Set()

  // The one wake-up another surface can join without replacing the window's:
  // the plain page's reply stream hears the same ask change, so its status
  // line can say the bot is waiting for the user's answer.
  function notify(approval) {
    try { onChanged(approval) } catch { /* a closed surface */ }
    for (const fn of extraChanged) {
      try { fn(approval) } catch { /* a closed surface */ }
    }
  }

  const approvals = {
    onChanged,

    /** Set the answering surface (the window waiter, or the REPL line). */
    setWait(fn) { wait = typeof fn === 'function' ? fn : null },

    /** Hear every ask change beside `onChanged`. Returns the unsubscribe. */
    addOnChanged(fn) {
      extraChanged.add(fn)
      return () => extraChanged.delete(fn)
    },

    /**
     * The ask a tool call makes before it runs. `wait` is the surface that
     * answers: the web process passes `waitForAnswer`, so the turn waits on
     * the window; the REPL passes its own line ask. The pending row is in
     * the store first, and answering it decides both. With no waiter at
     * all, deny: never silently allow.
     */
    async ask(approval) {
      notify(approval)
      let allowed = false
      if (typeof wait === 'function') {
        try {
          allowed = await wait(approval)
        } catch {
          allowed = false
        }
      }
      const row = data.getApproval(approval.id)
      if (row && row.status === 'pending') {
        data.decideApproval(approval.id, allowed ? 'allowed' : 'denied')
      }
      notify(approval)
      return allowed
    },

    /** Answer a pending ask. True when the row was still pending. */
    answerAlways(id) {
      const row = data.getApproval(id)
      if (!row || row.status !== 'pending') return false
      try {
        data.setPermission({ scope: 'bot', group: row.group, bot: row.bot, tool: row.name, effect: 'allow' })
      } catch { /* a rule write must not lose the answer below */ }
      return approvals.answer(id, true)
    },

    answer(id, allow) {
      const decided = data.decideApproval(id, allow ? 'allowed' : 'denied')
      if (!decided) return false
      const pending = waiting.get(Number(id))
      if (pending) {
        waiting.delete(Number(id))
        pending(allow === true)
      }
      notify(decided)
      return true
    },

    /**
     * For the web process: wait for `answer()`. The pending row is already
     * in the store, so a reload shows the same card on the same turn.
     */
    waitForAnswer(approval) {
      return new Promise((resolve) => {
        const done = (value) => {
          clearInterval(timer)
          waiting.delete(Number(approval.id))
          resolve(value)
        }
        waiting.set(Number(approval.id), done)
        // Poll the store too, so an answer typed in the REPL (a separate
        // process on the same database) ends this wait just as a window
        // click does: whichever answers first wins.
        const timer = setInterval(() => {
          const row = data.getApproval(approval.id)
          if (row && row.status === 'allowed') done(true)
          else if (row && row.status === 'denied') done(false)
        }, 200)
        timer.unref?.()
      })
    },

    /** Pending asks, oldest first, as the store holds them. */
    pending() {
      return data.pendingApprovals()
    },

    // Drop every waiter at shutdown so no turn hangs on a dead process.
    close() {
      for (const resolve of waiting.values()) resolve(false)
      waiting.clear()
    },
  }

  return approvals
}

/**
 * An approval for the window: the card shows who, which tool, and the
 * short arguments. A `dm-<bot>` group is the bot's own chat.
 */
export function approvalCard(row) {
  const mine = `dm-${row.bot}` === row.group
  return {
    id: row.id,
    botId: `bot:${row.bot}`,
    ...(mine ? {} : { roomId: `room:${row.group}` }),
    tool: row.name,
    detail: { text: approvalText(row.name, row.args) },
    at: Date.parse(row.createdAt) || Date.now(),
    answerable: true,
    // The window card shows its third button only when this is truthy:
    // `answerApproval(id, 'always')` then answers the ask and writes a
    // bot rule for this tool in this group. No second group-level button:
    // the card has room for one Always button, so group rules are set
    // from the permission screen and :perms instead.
    alwaysAllow: { scope: 'bot', tool: row.name },
  }
}
