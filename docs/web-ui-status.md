# The web window, control by control

fx-bot serves the DS-Bot window at `/`. The window speaks one channel,
`POST /api/bot` plus `api/bot/feed` and `api/bot/session`, and
`src/dscompat.js` answers it from the fx-bot SQLite store and the libfx agents.
Every other endpoint has no answer, because there is no DS Bot backend, no
DeepSeek Harness session, no relay, no cloud account and no usage metering.

**Of 36 controls, 16 work and 20 are dead. The 20 are removed.**

## Controls in the reachable window

| Control | Where | State | Why |
| --- | --- | --- | --- |
| Bot rows | sidebar | works | `state.bots` |
| Group rows | sidebar | works | `state.rooms` |
| Search (`Ctrl+K`) | sidebar | works | palette over bots, groups, messages |
| Collapse sidebar | sidebar | works | local layout only |
| Conversation pill | header | works | opens the bot / group panel |
| Composer text box | composer | works | `send` |
| Send | composer | works | `send` |
| `@name` in the composer | composer | works | mention picks the bot |
| Details tab | bot panel | works | name, model, members, reply mode |
| Default theme and language | window | works | applied from local defaults |
| Add menu (files, chat reference, goal, scheduled task) | composer | dead | `stage-file`, `resume`, `goal-control`, `schedules` |
| Dictate | composer | dead | host speech controller, no such backend |
| Start voice chat | composer | dead | `api/bot/session` voice mode, not served |
| Stop generating | composer | dead | fx-bot cannot cancel a turn |
| Retry / Continue | composer | dead | `resume` |
| Search this group | header | dead | `group-search` |
| `New…` (wide and rail) | sidebar | works | `create-bot`, `create-room` (New chat) |
| New chat / Create Bot / Create group chat | palette | works | `create-bot`, `create-room` |
| Edit Bot / Group settings | bot panel | works | `update-bot` (name/model/instructions), `update-room` (name/members/admin/mode) |
| New tab (browser, terminal, files) | bot panel | dead | `browser-*`, `terminal-*`, `workspace-*` |
| Rename | bot panel | works | `update-bot`, `update-room` |
| Bot label | bot panel | dead | `update-bot` |
| Bot notes (read-only) | bot panel | works | `state.bots[].notes`, from the `memories` table |
| Model picker | bot panel | dead | `bot-models`, `models` |
| Permission row | bot panel | dead | `computer-permission`, `session-permissions` |
| Tool approval (Allow once / Reject) | group header island, member rows, own-chat tail | works | `state.work.approvals`, `approval-answer` |
| Working folder | bot panel | dead | `folder-*`, `workspace-*` |
| Memory row and "Memory updated" notice | bot panel, header | works | `memory-view`, `memory-pin`, `memory-forget`, `memory-history`, `memory-restore` |
| Usage block | bot panel | dead | no token counts |
| Scheduled tasks row | bot panel | dead | `schedules` |
| Goal, todos, stop-work, task board, delegations | group panel | dead | `goal-*`, `bot-stop-task`, `task-*` |
| Browser and Computer tabs | bot panel | dead | DS Bot's own backends |
| Settings (reference DS-Bot dialog) | sidebar foot gear menu | opens; pages with a backend show fx-bot data, others show an honest error | `providers`, `models`, `folders`, `usage`, `schedules`, `settings-view` |
| Account, usage, connectors, schedules, sign-in | sidebar foot | dead (no row is shown) | DS Bot's own account and store |
| Inbox | sidebar | dead | `chat`, `inbox` |
| Theme and language pickers | Settings | dead | Settings is gone |

## What works

Plain chat: switch group, switch bot, read the group chat or one bot's chat,
see the tool lines the window draws, type, send, mention a bot, and open the
bot panel for what fx-bot can fill. The default theme and the locale packs
still apply.

Creating and editing: the sidebar `New…` button and the palette rows open New
chat, which creates a bot (name, optional model, optional instructions; empty
 model follows `FX_MODEL`) or a group (admin first, then members, optional
 name). A bot and a group may not share one name, because the window gives
 both the same id when they do. A typed name that the other side has is
 refused. With no group name, fx-bot derives one — for a group of bot `temp`
 it is `temp-group`, then `temp-group-2` — and it is never a bot name or a
 `dm-` name. A bot's own direct chat (`dm-<bot>`) is hidden and is not a
 group for this rule. The details panel has a rename field (save on blur) and a settings
entry (gear): the bot form edits name, model and instructions; the group form
edits name, members (add/remove) and admin, and keeps the Who answers control.
The group detail shows its members and the reply mode; the reply mode itself
can be changed there (see below). Delete is not served and is not shown.

## Tool approvals

Before, a bot that called `write_file`, `manage_bot` (except `list`),
`manage_group` (except `list`) or `remember` ran it at once: nothing in
fx-bot asked, in the REPL or in the window. A file appeared and a note was
saved with no yes in between.

Now each of those calls waits before it runs. The ask is a row in the
`approvals` table, so it survives a window reload with the same turn still
waiting. The window draws it as its own approval card — which bot, which
tool, and the arguments in short form (a file path with the content cut to
a few hundred characters, a note's text, a bot or group action) — in the
group header island and member rows, and in the bot's own-chat tail. Two
buttons only: **Allow once** and **Reject**. There is no always-allow
choice and no timeout that allows.

Allow runs the tool exactly as before, with the same result shape and the
same size caps. Reject returns a plain refusal as the tool result
(`the user refused <tool>, so it did not run`), so the bot carries on and
can tell the user it was refused; the tool never runs.

The window and the REPL both answer the same pending row, whichever comes
first; the other answer finds it already decided. In the REPL the ask
prints on its own line and the next typed `yes` or `no` answers it. Closing
the window does not hang the turn forever: pending asks stay in the store
for the next start to show again, and a turn in the closing process is
ended with a denial rather than left waiting. A bot cannot answer its own
ask; only the window card and the REPL line decide it. With no one to ask
(no waiter at all), the call is refused, never silently allowed.

A bot's notes (`remember` stored) also show now, read-only, in the bot
panel's Notes card: the bot's own notes and the ones shared with its
groups, newest first. Editing notes in the window is still not served.

## Bot status under a just-sent message

Under the message the user just sent, the window used to print a bare
"Sending…" line while no reply had arrived. The message is already stored
and the turn is already running at that point, so it said nothing, and it
stayed until the whole turn finished.

Now the line says which bot is working and what it is doing, in the same
pending-meta style as before: "<bot> is thinking" while the model runs,
"<bot> is using <tool>" while a tool call runs, and "<bot> is waiting for
your approval" while the bot waits on an approval card. When that bot's
reply arrives the line goes away and the reply takes its place. In
**all** mode every bot still to answer gets a line; in **chain** mode only
the bot whose turn it is, with a short "and N more follow" hint. A bot
whose turn fails (or a run that stops early) leaves a plain "<bot> could
not finish" line instead of a hanging status; the next send to the group
replaces it. The reconnecting case, where no turn record exists yet,
still shows "Waiting to confirm…".

The status comes from the turn lifecycle that already existed, not from a
timer or a fake typing indicator. `askTurn` reports progress
(`onProgress`: thinking / tool with its name / error), the compat layer
keeps one record per group (`turns`, keyed by group or by `dm-<bot>` for
an own chat) in `state` — top-level and inside `work`, both additive, so
an older window ignores it — and bumps the revision on every change so
the window pulls the new record at once. A pending approval marks its
bot `waiting` in that record. The plain page at `/simple` runs through
the same compat turn, so it hears the same states as additive `status`
SSE events beside the `reply`/`done` events it always got, and shows the
same words; its stream still ends with `done`, exactly once. The REPL is
unchanged: it prints its own `[tool …]` lines and the approval ask.

## The second layer, removed

A second audit found dead controls that still rendered and still could not be
served. Each is removed outright; none is greyed out and none says "coming
soon".

**Message hover toolbar** (`cells.js`): the "Add reaction" button, its emoji
strip and the saved-reactions row under a bubble are gone; all of them called
`toggleReaction`, which fx-bot does not serve. Kept: Reply (quotes into the
composer) and More (Copy and Download, both local).

**Details panel name and More menu** (`details-drawer.js`): the name field and
its save on blur are restored — `update-bot` / `update-room` are served now.
The `PanelMenu` "New tab" menu (with the side-app items behind it) stays
removed, because browser, terminal and workspace tabs need backends fx-bot
does not have.

**Details settings view** (`details-drawer.js`, `bot-settings.js`,
`group-settings.js`): the settings view is restored, reached by the gear
button (Edit Bot / Group settings). The bot form is reduced to the fields
fx-bot serves: name, model (text; empty follows `FX_MODEL`) and instructions.
The group form carries name, members (add a bot, remove a bot) and admin,
plus the unchanged **who answers** control — Admin, Everyone or Chain —
saving on the same `update-room` path as the other group fields (its
`mode` field), so the panel refreshes from the save answer. Every other
field stays removed: label, avatar,
notice, working folder, permission preset, approvals, chat background,
schedule and delete.

**Shortcuts dialog** (`shortcuts-dialog.js`, `app.js`): the dialog lists only
the 15 working rows. Removed: Switch Bot / Classic Agent (`switch-surface`),
Open Inbox, Toggle Bot browser, Open memory, New chat, Settings, Stop
generating, and the Customize button (which opened a settings page that does
not exist). `app.js` no longer passes `onCustomize`. Kept (15): Search
(command palette), Previous conversation, Next conversation, switch to
conversation 1–9, Back / Forward in history, Toggle sidebar, Toggle details,
Focus message input, Keyboard shortcuts, and the fixed rows Mention a Bot,
Send message, New line, Close active tab or overlay, and Close dialog or menu.

**Right panel workspace tabs** (`right-panel-tabs.js`): `buildWorkspaceTabs`
no longer emits Files, Changes or Terminal tabs; nothing serves them. It emits
only open preview and plugin tabs, and `app.js` no longer resolves a missing
active tab to a `files` tab.

## The three message surfaces

**Message hover toolbar** (`cells.js`): see the second layer above. Kept:
Reply, Copy, Download.

**Right-click context menu** (`context-menu.js`): removed Pin / Unpin, Move to
section, Mark as unread, Mute notifications, Rename Bot, Edit Bot, Group
settings, Rename group, Duplicate, Make Main Bot, Remove Main Bot role, Copy
conversation as Markdown, Give up waiting, Hide from sidebar and Delete. Each
one needs an endpoint fx-bot does not serve (`pin-order`, `section-*`,
`update-bot`, `set-flags`, `delete-bot`, `abandon-work`). Kept: Copy
conversation ID.

**Shortcuts dialog** (`shortcuts-dialog.js`): see the second layer above.

## The group panel's reply mode

Before, every group showed **Everyone**: the panel read `room.admin`, which this
channel does not send, so it fell back to `everyone`.
After, the panel reads `room.mode` and shows **Admin** for `admin`, **Everyone**
for `all`, and **Chain** for `chain` — the words the REPL prints. The store now
persists `chain` as its own value (it was mapped to `all` on write), meaning
every member in join order, each reading the earlier replies. The segmented
control in group settings writes the same value through `update-room`, so
the panel shows the new value at once, with no reload. The plain routes
`POST /api/bots`, `POST /api/bots/:name`, `POST /api/groups`,
`POST /api/groups/:name` and `POST /api/groups/:name/mode` serve the same
create/edit outside the window and return the updated object; the window
itself now saves through `update-room`/`update-bot` and pulls the roster
back on the save answer.

## Filling the endpoint gap, wave 1

The compat layer used to answer nine endpoints. The small ones that unlock
controls already drawn in the window are now real:

- **`delete-bot`** removes the bot row, its group memberships, its notes, its
  sessions, its tool-call rows and its message rows. It also removes the bot's
  own direct chat: the hidden `dm-<bot>` group goes with the bot, with its
  members, messages, tool calls, parts, notes, rules and approvals, so a bot
  the user has messaged one to one is never undeletable. It refuses, with code
  `bot/refused`, while the bot has a running turn or a pending approval, so
  no waiting work is dropped. When the main bot is deleted the next bot in
  list order becomes main, so `state` never names a bot that is gone. The
  REPL's `:rmbot` refuses only when the bot is admin of a real group (a
  `dm-` group never refuses).
- **`duplicate-bot`** copies the bot's instructions and model into a new bot
  named `<bot>-copy` (numbered when taken), with no memberships, notes or
  sessions.
- **`set-main`** {id, main} marks the bot the window shows as its main bot:
  one flag, cleared from the others, read back as `mainBotId`/`mainBotIds`
  and each bot entry's additive `main` key. `main: false` clears it.
- **`delete-room`** removes the group, its memberships, sessions, messages,
  tool-call rows, notes and approvals. It refuses the last group and a group
  with a running turn. The last-group rule protects only real groups: a
  `dm-` group is one bot's own chat, so deleting it is allowed even when it
  is the only group, and the window copes with zero groups (a fresh direct
  chat makes its `dm-` group again on the next send).
- **`stop-chat` {botId}, `stop-member-work` {roomId, botId} and
  `stop-room-work` {roomId}** are real cancels. libfx takes an `AbortSignal`
  on a durable prompt; the engine forwards each turn's signal to the model
  call, so a stop ends the call, the turn ends as failed with detail
  `stopped`, and the status line shows "<bot> was stopped" instead of
  hanging. A stop in a group turn names just that bot: later bots still run.
  A pending approval for a stopped bot is denied, so the turn does not wait
  forever on a card nobody will click. `stop-chat` with no running turn is a
  no-op that still returns true.
- **`changes-check`** {sessionId, seq} answers exactly `true` or `false`,
  which is all the caller reads. fx-bot has no per-turn file snapshot and no
  git workspace of its own, so it answers from what it does have: the group
  log's recorded tool calls plus the workspace folder under
  `$FX_HOME/bot/workspace`. It is true only when a file a recorded tool call
  touched still exists there. It invents no diff. The review pane itself
  still asks for `workspace-changes`, which is not served yet.

Every store change bumps the revision and emits the roster feed event, like
`create-bot` and `update-bot`. A refusal carries a `bot/refused` code and a
plain sentence; the window shows that sentence in its toast (`hostText` in
`api.js`). `BROWSER_ALLOWED` in `web/ds-bot/src/shared/browser-endpoints.js`
is documentation only here: nothing on the fx-bot side reads it, and the
client gate is not consulted on this server. It is not enforced in this
wave.

## Filling the endpoint gap, wave 2

The compat layer now also answers these endpoints from the store:

- **`file-text` {file}** reads a file from the bot workspace
  (`$FX_HOME/bot/workspace`, or `FX_WORK_DIR`) with the same traversal guard
  the file tools use (`resolveInside`), and refuses files over 256 KiB, the
  write cap. It returns `{whole: true, text, length, file}`, which is the
  shape the fold reader checks. A missing file returns `undefined`, which
  the caller already treats as "could not read it".
- **`room-progress` {roomId}** returns one entry for a running turn:
  `{callId, replies: [], speaking, current, next, phase}`. `speaking` is
  the one bot whose turn it is (fx-bot runs bots one at a time); `next`
  names the bots still to answer. No turn, no entry. The `replies` the
  window polls for while a round runs are empty here: fx-bot has no relay
  call, so settled rounds draw from `group-rows` instead. That field is
  honestly empty, not filled.
- **`earlier` {sessionId, cursor}** pages the `messages` table by
  `{part: 0, beforeSeq, first}` cursors, like `room-chat` does by id. Items
  are `bot`/`user` for a bot's own chat and `post`/`user` for a group.
  `cursor` is null at the oldest row. `btw` is always empty: fx-bot has no
  aside cards. `deliverables` is ignored.
- **`group-rows` {roomId, from, to?, anchor?}** reads message rows in the
  `from`..`to` id range as relay replies (`{botId, name, color, text,
  roomSeq, time}`), with `open: false` and `speaking: []`. `anchor` is
  ignored: fx-bot keeps no ledger anchor, so a relay range names rows by
  id alone. User rows in the range are left out, as the live round draws
  them separately.
- **`task-note` {roomId, id, text}** and **`task-cancel` {roomId, id}**
  store and cancel per-group task notes in the new `group_tasks` table
  (group, task id, text, state, created_at). Both return true and bump the
  revision. The task board itself is drawn from `state` tasks, which
  fx-bot does not build yet, so a note has no board row to show on until
  that lands; the stored note is the honest record.
- **`usage` {timeZone}** returns real counts only: totals and per-bot and
  per-group messages, turns, tool calls, approvals, and `since` (the first
  logged activity), under `counts`. The page's own shape (`now`, `rows`,
  `owners`, `models`, `kinds`) is filled with those counts in the message
  slot and zeroes in every token slot, because the store keeps no token
  numbers. It invents no token estimate.
- **`run-stats` {botId}** returns `{sessionStats: {turns}, tokenUsage: null,
  contextPressure: null, counts}`. The details line reads turns from
  `sessionStats.turns`; speed, cache and context stay empty because fx-bot
  records none of them.
- **`schedules`, `schedule-create`, `schedule-delete`, `schedule-pause`,
  `schedule-run`, `schedule-enable`, `schedule-test`** are backed by the
  new `schedules` table (bot or group, title, prompt, script, mode, kind,
  timing, enabled). Nothing fires them yet: there is no runner in this
  wave. `schedule-run` and `schedule-test` say so plainly
  ("scheduled tasks do not run yet") instead of faking a result. The view
  name for a group target is `roomId`; for a bot target it is `botId` with
  a `dm-<bot>` session id. The REPL gains `:schedules` to list the stored
  rows.
- **`memory-view`** {botId} or {roomId} lists notes newest first from the
  `memories` table: a bot's own notes as scope `own` and its group-shared
  notes as scope `team`; a group view lists the notes shared with that
  group as scope `group`. Entries carry `text`, `scope`, `topic: null`,
  `added` (date), `by: null`, `source: null`, `until: null`,
  `expired: false`, `pinned: false`. `summary` is null and the panel
  shows its empty summary state; `summarizing` is false. `sizes` are real
  character counts of the listed entries; `limits` are the store caps
  (4096). The other `memory-*` endpoints stay refused.
- **`memory-ask` {botId|roomId, text}** answers by a simple text search
  over those notes: words from the question are matched in note text and
  tags, best matches first. No model call, no embeddings. It returns
  `{reply, changes: [], view}`; `changes` is empty because a search
  changes nothing.

Fields the window reads that fx-bot cannot fill truthfully, and what they
now hold: usage token slots (0), run-stats speed/cache/context (absent),
schedule runner results (an error sentence), memory summary/by/source/
pinned/topic/dates beyond the note date (null/false), `earlier` btw cards
(empty), and `room-progress` replies while a round runs (empty).

## What was removed, commit by commit

- `src/dscompat.js`: the `session-page`, `set-prefs`, `session-model`,
  `session-permissions`, `session-controls` and `session-feedback` answers. No
  working screen reads them and fx-bot cannot fill them.
- `web/ds-bot/src/client/sidebar.js`: the account launcher, plugin button,
  update button, inbox rows and both `New…` buttons.
- `web/app/ui/src/app.js`: the Settings gear, and the shortcut-availability
  flags for surface, browser, inbox, memory, group search and settings.
- `web/ds-bot/src/client/palette.js`: Inbox, switch surface, browser, new
  section, Settings, new chat, create Bot and create group chat rows.
- `web/ds-bot/src/client/shortcuts-model.js`: `settings` gains a
  `requiresSettings` flag.
- `web/ds-bot/src/client/header.js`: the group-search button and the memory
  notice.
- `web/ds-bot/src/client/composer.js`: the Add menu, the dictation button and
  the voice button.
- `web/app/ui/src/composer-area.js`: Stop, Retry and Continue.
- `web/ds-bot/src/client/details-drawer.js`: Edit Bot, Group settings, New tab,
  rename, label, model picker, permission row, working folder, notes editing,
  memory, usage, scheduled tasks, Browser and Computer tabs, and the group
  panel's goal, todos, stop, task board, delegations and notice.
- `web/app/ui/src/overlays-lazy.js`, `web/ds-bot/src/client/overlays.js`: the
  Settings dialog block.
- Deleted: `settings.js`, `settings-shell.js`, `settings-entry.js`,
  `settings-entry-lazy.js`, `settings-pages.js`, `settings-pages-lazy.js`,
  `settings-overview.js`, `settings-preferences.js`, `settings-palette.js`,
  `settings-tour.js`, `phone-page.js`, `phone-browser.js`, `im-page.js`,
  `cloud-account.js`, plus `team-actions.js`, `cloud-auth-issuer.js`,
  `remote-endpoints.js` and `dsh-primitives-shims.js` from the last pass.
- `web/ds-bot/src/client/index.js` no longer installs the settings shell, and
  `web/vite.config.mjs` no longer collects its CSS.

## Tool permissions, wave 3

Tool calls no longer ask every time. Rules live in the new
`tool_permissions` table (id, scope, group_name, bot_name, tool, effect,
created_at): scope `group` or `bot`, effect `ask`, `allow` or `deny`, and an
empty tool name (also written `*`) means every tool. One row per
scope+group+bot+tool, replaced on write. A bot rule wins over a group rule;
within a scope an exact tool rule wins over the every-tool rule; with no rule
the default stays `ask`, the old behaviour.

- **Ask path** (`src/tools.js`): rules are read where the approval row is
  created. `allow` runs the tool with no ask and the call is still recorded;
  `deny` refuses at once with the same plain sentence a rejected ask returns
  (`the user refused <tool>, so it did not run…`) and never waits; `ask` is
  unchanged. Hard guard: `manage_bot`/`manage_group` actions other than
  `list` always ask, even under an `allow` rule — a rule may deny them, never
  skip the ask.
- **Approval card**: pending approvals now carry `alwaysAllow: {scope:
  'bot', tool}`, which is the flag the card (`approval-card.js`) gates its
  third button on. Clicking **Always allow** sends choice `always` through
  `approval-answer`; it answers the ask as allow and writes that bot rule.
  The card has room for one Always button, so there is no second group-level
  button: group rules are set from the permission screen and `:perms`.
- **Endpoints**: `capability-save`, `capability-delete`,
  `capability-approve` and `bot-capability` (actions.js:627-630) are served
  from `tool_permissions`. The frontend form sends MCP/skill fields fx-bot
  does not keep (transport, command, url, content, items); those are accepted
  and ignored, and the rule is keyed by the capability `name` as the tool.
  `approved` on a saved capability reads back as allowed through the group
  rule it wrote. `bot-capability` maps attached/always to `allow`, catalog
  to `ask`, and off/detached writes no rule. `capabilityStatuses` stays `{}`
  (no MCP connections exist to report). Every change bumps the revision and
  emits the roster feed event.
- **`state`**: additive `permissions` key (all rules), plus per-bot
  `permissions`/`capabilities`/`packs` (empty lists) and per-room group
  `permissions`. No existing key renamed or dropped.
- **REPL**: `:perms` lists rules; `:perms <group> <bot|*> <tool|*> ask|allow|deny`
  sets one (`*` bot = group scope, `*` tool = every tool).
- **Cleanup**: deleting a bot drops its bot rules, deleting a room drops its
  rules, and renaming a bot or room moves the rows, so the table keeps no
  orphans.
- **Still not served**: the MCP/skill/pack execution itself (the save form's
  transport/command/url/content fields have no honest reader here), and
  `capabilityStatuses` connection states. Group-level Always from the card
  (see above) is set here instead.

## Session pages, staging, exchange, memory writes, wave 4

- **`session-page`** serves two shapes the frontend already sends. The
  session transcript (`web/app/ui/src/session-chat.js`) sends `{sessionId,
  beforeSeq, throughSeq, maxMessages (40)}` and reads `records[].event`
  with `hasMore`; fx-bot builds the same turn events `sessionEvents`
  builds for the live follow, paged by message id the way `earlier` is,
  so `seq` is page-local and turn numbers are the real turn count from
  the store. The bot activity dialog (`group-activity.js`) sends
  `{groupActivity: {roomId, botId, since, switching, handle}}` and reads
  `status`, `startedAt`, `finishedAt`, `step`, `truncated`, `canStop`,
  `trigger`, `goal`, `recentError`, `approvalIds`, `rows[]` (`seq, kind,
  name, status, step, text`) and `handle`. Rows come from the group's
  message rows and tool calls for that bot, newest 40. `trigger` and
  `goal` stay null (fx-bot stores no assignment text), and `handle` is
  echoed back unchanged.
- **`stage-file` {name, data, mediaType?}** and **`stage-image`
  {mediaType, data, name?}** take base64 `data` (the composer's fallback
  path in `composer-area.js`) and copy it into the bot workspace under
  `uploads/` with a safe stored name. They return `{id, name, size,
  mediaType, path}` where `id` is the `uploads/…` path the composer
  then sends. Image types are jpeg/png/webp/gif only. The cap is 16 MiB
  per file (the frontend fallback); `state` now also carries
  `imageLimits` (16 MiB files, 64 MiB batch, 10 images) so the composer
  reads the same numbers. Oversized or wrong-type files are refused
  with a plain sentence. `send` accepts the staged ids in `images` /
  `files`: an id that is not on disk is refused, and attachments reach
  the message store only as staged files — the log row keeps the text,
  and a file with no text uses the stored file names as its text.
  The upload route (`POST /api/bot/upload`, `actions.uploadAttachment`)
  is still not served; the composer falls back to these endpoints.
- **`exchange` {a, b}** is a second view of the group log: rows by
  either bot in groups both belong to, oldest first, `{id, from, to,
  text, length, time, role: 'reply', roomId}`, text cut at 4000 chars
  with `length` the whole length. **`exchange-text` {id, a?, b?}**
  returns `{text, whole: true, length}` for one row, or `undefined`
  when the row is gone or not by either bot. No second copy is stored.
- **`memory-forget`, `memory-pin`, `memory-history`** are the write
  side of the memory panel. Forget deletes the note row the panel
  picked (by subject, scope and text, the way the panel sends it) and
  returns the fresh `memory-view`. Pin sets the new `pinned` column on
  `memories`; `memory-view` reads it back. History pages the new
  `memory_changes` table (`bot, group_name, note_id, op, scope, text,
  by_name, created_at`) as `{rows: [{id, op, scope, text, by, time,
  restored: false, noteId, bot, group}], more}`, newest first, with
  `before` as the change-id cursor. Every add and forget writes a
  change row (`add` by the bot, `remove` by `user`); pin flips are not
  logged. Undo (`memory-restore`) undoes the picked change by id, or
  the newest change when no id is given. `memory-view` now returns a
  summary built from the notes (pinned first) and orders pinned notes
  first. The dialog's Move, layer and tidy controls are not shown:
  the server has no `memory-move`, `memory-layer` or
  `memory-tidy-undo` endpoint for them.
- **`workspace-changes` {sessionId, seq, index?}** serves the change
  review pane honestly from the bot workspace. Without `index` it
  returns `{sessionId, seq, turn, total, added: 0, deleted: 0, files:
  [{index, path, display, added: 0, deleted: 0, binary, oversized,
  exists, size}]}` for the files the message's turn wrote with
  `write_file` and that still exist. With `index` it returns the one
  file as `{kind: 'text', path, before: false, after: true, coarse:
  true, truncated: false, hunks}` where the hunk is a whole-file
  addition (fx-bot keeps no before-image, so there is no line diff),
  or `{kind: 'binary'}` / `{kind: 'oversized'}` / `{kind: 'missing'}`.
  No git diff and no invented hunks: `added`/`deleted` counts stay 0
  because there is no before text to count against.

Apache headers of the files that stay are untouched, and the NOTICE is intact.

## Upload route, parts, resume, undo, wave 5

The last core list. Read each call site for the exact payload and the fields read back.

- `POST /api/bot/upload`: the composer sends one raw body with `X-Upload-Kind`, `X-File-Name`, `X-Media-Type` headers and reads `{ok:true, value:{id,name,size,mediaType,path}}`. Bytes go through the same `uploads/` path and the same 16 MiB cap as `stage-file`/`stage-image`. A 404/405 or a structured error makes the composer fall back to base64 RPC; serving the route means the fallback is not needed.
- `memory-restore`: undo the newest not-yet-undone change for the bot (or group) from `memory_changes`. A removed note is re-added; an added note is removed. The change row is marked `undone`, history shows `restored: true`, and the revision bumps. It covers only the newest change per bot/group, pin flips are not logged so they cannot be undone, and undoing an undo writes a fresh change row, so repeated restores ping-pong rather than walking back through history.
- `new-part` `{botId}`: starts the next part in the bot's own chat, returns `{botId, part, partIndex, sessionId}`. `group-new-part` `{roomId, botIds?}` starts a part for idle member chats and returns `{switched, alreadyClean, skipped:[{botId,reason:'busy'}], roomId}`. Messages gained a `part` column and a small `chat_parts` table holds the current part per group. `room-chat` and `earlier` return only the current part by default; `earlier` takes `cursor.part` for an older part.
- `resume` `{botId, sessionId?, roomId?}`: re-runs the bot's last unanswered user message under the same turn id, with no duplicate user row. Refused while the turn is still running; answers `{resumed:false, reason}` when the turn was already answered or there is no unanswered message.
- `answer-question` / `dismiss-question`: fx-bot has no question type and never creates one (`questions:{}` in state, nothing writes a question), so there is no waiting question to map to an approval row. `answer-question` refuses plainly (`bot/not-found`: no waiting question); a silent ok would lie. `dismiss-question` answers `{dismissed:true}`.
- `view-reply` / `dismiss-view`: fx-bot keeps no view state (`views:{}`, `resolvedViews:{}`), so nothing waits for a view answer. `view-reply` answers `{applied:false, reason:'no view is waiting'}`; `dismiss-view` answers `{dismissed:true}`. No table was added for questions or views.
- `btw-delete` `{sessionId, cardId}`: deletes the message row the card names when that row exists in that chat, answers `{deleted, id}` and bumps the revision. A missing row answers `{deleted:false}`.

New store pieces: `messages.part` column, `chat_parts` table, `memory_changes.undone` column.

## Kept, and why

- **The browser pane is gone; its detail host stays.** `browser-pane.js` is
  deleted along with its Browser and Computer pages and `BROWSER_CSS`. It also
  hosted `BotPanel`, the shell that renders `DetailsDrawer`, so that shell
  moved into the small `web/ds-bot/src/client/bot-panel.js`; the only other
  export the shells used, `PANEL_LINGER_MS`, is in
  `web/ds-bot/src/client/panel-linger.js`. `build:web` stays clean.
- **The right-side panel shows the bot or group detail only**: browser, side
  apps and workspace tabs are gone with the pane. The detail page itself stays
  and fills from fx-bot.
- **The connector, capability, secret, plugin, usage, phone and browser
  settings modules**: they were only reached from the Settings pages that are
  now gone. The ones that other modules still import stay.
- **`bot/not-found` for every other endpoint**: a screen that finds a way in gets
  a plain error in its toast, not a crash.
- **The notifications, telemetry notice and update check**: they render nothing
  without DS Bot's shell data.
