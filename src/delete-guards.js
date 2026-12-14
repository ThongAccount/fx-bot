// The delete guards one place: the last-group rule, the running-turn rule
// and the waiting-approval rule.
//
// The window endpoints in dscompat.js and the REPL plans in manage.js used
// to keep their own copies, and the REPL copies drifted behind. Both now
// call the checks here, so the sentences stay the same on both paths.
//
// The plans in manage.js only get `data`, so the caller passes what they
// cannot read from the store: `runningGroups` names the groups with a turn
// running in the caller's process. The window layer passes the groups of
// its own turn map; the REPL passes the group of the turn it runs itself.
// Approval rows live in the store (src/data.js), so that check needs no
// caller input: every process can read a pending ask for the bot.

/** Groups the user made: every group except a bot's own `dm-<bot>` chat. */
export function visibleGroups(data) {
  return data.listGroups().filter((group) => !group.name.startsWith('dm-'))
}

/**
 * `cannot delete the last group` when the group is a real one (not a `dm-`
 * chat) and it is the only real group left. A `dm-` group is one bot's own
 * chat, never a room the user made, so the rule does not protect it:
 * deleting it may leave zero groups on a fresh home, and the roster already
 * copes with no rooms. A new direct chat simply makes its `dm-` group again
 * on the next send. Returns the refusal line, or null when the delete may go.
 */
export function lastGroupRefusal(data, groupName) {
  if (groupName.startsWith('dm-')) return null
  if (visibleGroups(data).length <= 1) return 'cannot delete the last group'
  return null
}

/**
 * The refusal for deleting a bot while a turn runs in one of its groups or
 * while an approval waits for it. `runningGroups` is a Set of group names
 * with a turn running in the caller's process. Returns the same sentence
 * the window endpoint uses, or null when the delete may go.
 */
export function botDeleteRefusal(data, botName, runningGroups = new Set()) {
  const running = data.groupsForBot(botName).filter((group) => runningGroups.has(group))
  if (running.length > 0) {
    return `cannot delete ${botName} while its turn is running in ${running.join(', ')}. Stop the turn first or wait for it to finish.`
  }
  if (data.pendingApprovals().some((row) => row.bot === botName)) {
    return `cannot delete ${botName} while an approval is waiting for your answer. Allow or reject it first.`
  }
  return null
}

/**
 * The refusal for deleting a group while a turn runs in it. Returns null
 * when the delete may go.
 */
export function groupDeleteRefusal(data, groupName, runningGroups = new Set()) {
  if (runningGroups.has(groupName)) {
    return `cannot delete ${groupName} while a turn is running in it. Stop the turn first or wait for it to finish.`
  }
  return null
}
