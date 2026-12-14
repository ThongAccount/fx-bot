// The delete guards one place: the last-group rule, the running-turn rule
// and the waiting-approval rule.
//
// The window endpoints in dscompat.js and the REPL plans in manage.js used
// to keep their own copies, and the REPL copies drifted behind. Both now
// call the checks here, so the sentences stay the same on both paths.
//
// Running turns live in the store (src/data.js): the process that runs a
// turn writes a row when the turn starts, touches it while the turn runs
// and removes it when the turn ends, fails or is stopped. Both front ends
// read those rows here, so a turn running in the window refuses a REPL
// delete and a turn running in the REPL refuses a window delete. Rows a
// dead process left behind are stale and are pruned by the store read, so
// they never block a delete for ever. Approval rows live in the store too,
// and need no caller input either.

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
 * The groups with a turn running, read from the store. `data.runningTurns()`
 * already leaves stale rows out, so a row left by a process that is gone
 * never counts.
 */
export function runningGroupsOf(data) {
  if (typeof data.runningTurns !== 'function') return new Set()
  return new Set(data.runningTurns().map((row) => row.group))
}

/**
 * The refusal for deleting a bot while a turn runs in one of its groups or
 * while an approval waits for it. Returns the same sentence the window
 * endpoint uses, or null when the delete may go.
 */
export function botDeleteRefusal(data, botName) {
  const running = runningGroupsOf(data)
  const busy = data.groupsForBot(botName).filter((group) => running.has(group))
  if (busy.length > 0) {
    return `cannot delete ${botName} while its turn is running in ${busy.join(', ')}. Stop the turn first or wait for it to finish.`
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
export function groupDeleteRefusal(data, groupName) {
  if (runningGroupsOf(data).has(groupName)) {
    return `cannot delete ${groupName} while a turn is running in it. Stop the turn first or wait for it to finish.`
  }
  return null
}
