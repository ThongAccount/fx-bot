// Which bots answer a plain `:post <group> <message>`, the order they run in,
// and the question the REPL asks first when a group's reply mode is "all".
// Kept pure so a test can check the rule without a model.

/**
 * The bots that answer, in the order they run: the admin alone for "admin";
 * for "all", the admin first and then the other members by join order; for
 * "chain", every member in join order, each reading the earlier replies.
 */
export function replyTargets({ adminBot, replyMode, members }) {
  const list = Array.isArray(members) ? members : []
  if (replyMode === 'chain') return [...list]
  if (replyMode === 'all') {
    return [adminBot, ...list.filter((bot) => bot !== adminBot)]
  }
  return [adminBot]
}

export function askLine(bots) {
  return `This calls ${bots.length} bots, one after another: ${bots.join(', ')}. Type yes to send.`
}

export function isYes(line) {
  return typeof line === 'string' && line.trim().toLowerCase() === 'yes'
}
