// Which bots answer a plain `:post <group> <message>`, and the question the
// REPL asks first when a group's reply mode is "all". Kept pure so a test can
// check the rule without a model.

/** The bots that answer: the admin only, or every member for "all". */
export function replyTargets({ adminBot, replyMode, members }) {
  const list = Array.isArray(members) ? members : []
  if (replyMode === 'all') return list.slice()
  return [adminBot]
}

export function askLine(bots) {
  return `This calls ${bots.length} bots: ${bots.join(', ')}. Type yes to send.`
}

export function isYes(line) {
  return typeof line === 'string' && line.trim().toLowerCase() === 'yes'
}
