# The web window, control by control

fx-bot serves the DS-Bot window at `/`. The window speaks one channel,
`POST /api/bot` plus `api/bot/feed` and `api/bot/session`, and
`src/dscompat.js` answers it from the fx-bot SQLite store and the libfx agents.
Every other endpoint has no answer, because there is no DS Bot backend, no
DeepSeek Harness session, no relay, no cloud account and no usage metering.

**Of 34 controls, 14 work and 20 are dead. The 20 are removed.**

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
| Bot label and notes | bot panel | dead | `update-bot` |
| Model picker | bot panel | dead | `bot-models`, `models` |
| Permission row | bot panel | dead | `computer-permission`, `session-permissions` |
| Working folder | bot panel | dead | `folder-*`, `workspace-*` |
| Memory row and "Memory updated" notice | bot panel, header | dead | `memory-view` |
| Usage block | bot panel | dead | no token counts |
| Scheduled tasks row | bot panel | dead | `schedules` |
| Goal, todos, stop-work, task board, delegations | group panel | dead | `goal-*`, `bot-stop-task`, `task-*` |
| Browser and Computer tabs | bot panel | dead | DS Bot's own backends |
| Settings, every page in it | window | dead | `engine-settings-*`, `set-prefs` |
| Account, usage, connectors, schedules, sign-in | sidebar foot | dead | DS Bot's own account and store |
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
name). The details panel has a rename field (save on blur) and a settings
entry (gear): the bot form edits name, model and instructions; the group form
edits name, members (add/remove) and admin, and keeps the Who answers control.
The group detail shows its members and the reply mode; the reply mode itself
can be changed there (see below). Delete is not served and is not shown.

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

## What was removed, commit by commit

- `src/dscompat.js`: the `session-page`, `set-prefs`, `session-model`,
  `session-permissions`, `session-controls` and `session-feedback` answers. No
  working screen reads them and fx-bot cannot fill them. `stop-chat` stays
  because the chat code calls it; the Stop button that called it is gone.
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

Apache headers of the files that stay are untouched, and the NOTICE is intact.

## Kept, and why

- **`stop-chat`** in `src/dscompat.js`: the chat code posts it. It answers true
  and the turn runs on; no button in the window calls it now.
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
