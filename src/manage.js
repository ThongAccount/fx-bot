// The user's own team commands: :add, :remove, :mode, :admin, :main, :dupbot,
// :rmbot, :rmgroup, :schedules, :perms, :pin, :forget, :undo.
//
// They act as the user, not as a bot, so they skip the bot-admin rule that
// manage_group enforces. Each function returns one line to print: either what
// changed or why it was refused. Nothing here throws for a normal refusal.

// Called with the shared delete guards (src/delete-guards.js): the window
// endpoints and these plans refuse with the same sentences. Running-turn
// and approval rows are in the store, so each guard reads them itself and
// a turn in the other process still refuses the delete here.
import { botDeleteRefusal, groupDeleteRefusal, lastGroupRefusal } from './delete-guards.js'

function fail(line) {
  return { line, apply: null }
}

export function addMember(data, groupName, botName) {
  const group = data.getGroup(groupName)
  if (!group) return `no such group "${groupName}"`
  const bot = data.getBot(botName)
  if (!bot) return `no such bot "${botName}"`

  const before = data.isMember(group.name, bot.name)
  data.addMember(group.name, bot.name)
  const members = data.listMembers(group.name).length
  return before
    ? `${bot.name} is already in ${group.name} (members=${members})`
    : `added ${bot.name} to ${group.name} (members=${members})`
}

export function removeMember(data, groupName, botName) {
  const group = data.getGroup(groupName)
  if (!group) return `no such group "${groupName}"`
  if (!data.isMember(group.name, botName)) {
    if (!data.getBot(botName)) return `no such bot "${botName}"`
    return `${botName} is not in ${group.name}`
  }

  if (data.listMembers(group.name).length === 1) {
    return `cannot remove ${botName}: ${group.name} would have no members`
  }
  if (group.adminBot === botName) {
    return `cannot remove ${botName}: it is the admin of ${group.name}. Set a new admin first.`
  }

  data.removeMember(group.name, botName)
  return `removed ${botName} from ${group.name} (members=${data.listMembers(group.name).length})`
}

export function setMode(data, groupName, mode) {
  const group = data.getGroup(groupName)
  if (!group) return `no such group "${groupName}"`
  if (mode !== 'admin' && mode !== 'all' && mode !== 'chain') return 'mode must be admin, all or chain'
  if (group.replyMode === mode) return `${group.name} already answers in ${mode} mode`

  data.setGroupReplyMode(group.name, mode)
  return `${group.name} now answers in ${mode} mode`
}

export function setAdmin(data, groupName, botName) {
  const group = data.getGroup(groupName)
  if (!group) return `no such group "${groupName}"`
  const bot = data.getBot(botName)
  if (!bot) return `no such bot "${botName}"`
  if (group.adminBot === bot.name) return `${bot.name} is already the admin of ${group.name}`
  if (!data.isMember(group.name, bot.name)) {
    return `cannot make ${bot.name} admin: it is not in ${group.name}. Add it with :add ${group.name} ${bot.name}`
  }

  data.setGroupAdmin(group.name, bot.name)
  return `admin of ${group.name} is now ${bot.name}`
}

export function setMainBot(data, botName) {
  const bot = data.getBot(botName)
  if (!bot) return `no such bot "${botName}"`
  if (bot.main === true) return `${bot.name} is already the main bot`
  data.setBotMain(bot.name, true)
  return `${bot.name} is now the main bot`
}

export function pinMemoryNote(data, botName, text, pinned = true) {
  const bot = data.getBot(botName)
  if (!bot) return `no such bot "${botName}"`
  const note = data.memoryNotes({ bot: bot.name }).find((row) => row.text === text)
  if (!note) return `no such note "${text}" for ${bot.name}`
  data.setMemoryPinned(note.id, pinned === true)
  return `${pinned === true ? 'pinned' : 'unpinned'} "${text}" for ${bot.name}`
}

export function forgetMemoryNote(data, botName, text) {
  const bot = data.getBot(botName)
  if (!bot) return `no such bot "${botName}"`
  const note = data.memoryNotes({ bot: bot.name }).find((row) => row.text === text)
  if (!note) return `no such note "${text}" for ${bot.name}`
  data.deleteMemory(note.id)
  return `forgot "${text}" for ${bot.name}`
}

export function undoMemoryNote(data, botName) {
  const bot = data.getBot(botName)
  if (!bot) return `no such bot "${botName}"`
  const result = data.undoMemoryChange({ bot: bot.name })
  if (!result) return `nothing to undo for ${bot.name}`
  return `undid a memory change for ${bot.name}`
}

export function duplicateBot(data, botName) {
  const source = data.getBot(botName)
  if (!source) return `no such bot "${botName}"`
  const copy = data.duplicateBot(source.name)
  return `duplicated bot ${source.name} as ${copy.name} (no groups, no notes)`
}

export function listPermissions(data, group) {
  let rows
  try {
    rows = group ? data.permissionsForGroup(group) : data.listPermissions()
  } catch (error) {
    return error.message
  }
  if (rows.length === 0) return 'no permission rules'
  return rows.map((row) => {
    const who = row.scope === 'group' ? `${row.group} *` : `${row.group} ${row.bot}`
    return `${who} ${row.tool || '*'} ${row.effect}`
  }).join('\n')
}

export function setPermission(data, group, bot, tool, effect) {
  if (!group || !bot || !tool || !effect) {
    return 'Usage: :perms <group> <bot|*> <tool|*> ask|allow|deny'
  }
  if (effect !== 'ask' && effect !== 'allow' && effect !== 'deny') {
    return `effect must be ask, allow or deny, not "${effect}"`
  }
  try {
    const scope = bot === '*' ? 'group' : 'bot'
    const row = data.setPermission({ scope, group, bot: scope === 'bot' ? bot : '', tool: tool === '*' ? '' : tool, effect })
    return `set ${row.group} ${scope === 'group' ? '*' : row.bot} ${row.tool || '*'} ${row.effect}`
  } catch (error) {
    return error.message
  }
}

export function listSchedules(data) {
  const rows = data.listSchedules()
  if (rows.length === 0) return 'no schedules'
  const lines = rows.map((row) => {
    const who = row.bot ?? `group ${row.group}`
    return `${row.id} ${who} ${row.title} ${row.kind} ${row.timing} ${row.enabled ? 'enabled' : 'paused'}`
  })
  lines.push('schedules are stored only; nothing fires them yet')
  return lines.join('\n')
}

/**
 * A bot that leads a real group would leave it without an admin, so that is
 * refused. The bot's own chat (`dm-<bot>`) is not a real group: it is hidden,
 * the bot is always its admin, and deleting the bot removes it with the bot,
 * so it never counts here.
 */
export function deleteBotPlan(data, botName, { sessions }) {
  const bot = data.getBot(botName)
  if (!bot) return fail(`no such bot "${botName}"`)

  const led = data
    .listGroups()
    .filter((group) => group.adminBot === bot.name && group.name !== `dm-${bot.name}`)
    .map((group) => group.name)
  if (led.length > 0) {
    return fail(`cannot delete ${bot.name}: it is the admin of ${led.join(', ')}. Set a new admin first.`)
  }

  const refused = botDeleteRefusal(data, bot.name)
  if (refused) return fail(refused)

  const seen = data.botFootprint(bot.name)
  return {
    line: `delete bot ${bot.name}? groups=${seen.groups} sessions=${seen.sessions} notes=${seen.notes}. Type yes.`,
    // The session files are libfx's, not rows, so they stay on disk on purpose.
    apply: () => {
      data.deleteBot(bot.name)
      return `deleted bot ${bot.name}. Its session files stay under ${sessions}.`
    },
  }
}

export function deleteGroupPlan(data, groupName) {
  const group = data.getGroup(groupName)
  if (!group) return fail(`no such group "${groupName}"`)

  const lastGroup = lastGroupRefusal(data, group.name)
  if (lastGroup) return fail(lastGroup)
  const running = groupDeleteRefusal(data, group.name)
  if (running) return fail(running)

  const seen = data.groupFootprint(group.name)
  return {
    line: `delete group ${group.name}? members=${seen.members} sessions=${seen.sessions} messages=${seen.messages} notes=${seen.notes}. Type yes.`,
    apply: () => {
      const gone = data.deleteGroup(group.name)
      return `deleted group ${group.name} (members=${gone.members} sessions=${gone.sessions} messages=${gone.messages} notes=${gone.notes}).`
    },
  }
}
