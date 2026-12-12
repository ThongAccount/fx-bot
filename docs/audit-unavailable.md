# What fx-bot cannot serve the window

This is the audit list behind `docs/web-ui-status.md`. It records, from the
read-only audit of the vendored DS-Bot window, every control or endpoint that
fx-bot cannot serve, and what was done about it. Both documents must stay in
step: `web-ui-status.md` describes what is left in the window; this file
records why the rest is not there.

fx-bot serves the window one channel — `POST /api/bot`, `api/bot/feed` and
`api/bot/session`, answered by `src/dscompat.js` — plus its own routes
(`/`, `/simple`, `/api/state`, `/api/messages`, `/api/groups/:name/messages`,
`/api/groups/:name/mode`, `/api/bots`, `/api/bots/:name`, `/api/groups`,
`/api/groups/:name`, `/api/events`). Everything the
window asks for beyond that has no answer: there is no DS Bot backend, no
DeepSeek Harness session, no relay, no cloud account and no usage metering.

## First layer

| Dead control / endpoint | Removed from | Endpoint fx-bot does not serve |
| --- | --- | --- |
| Add reaction, emoji strip, saved reactions | `cells.js` hover toolbar | `toggleReaction` |
| Right-click menu rows (pin, move, mute, rename, edit, settings, duplicate, main-bot, markdown, give up, hide, delete) | `context-menu.js` | `pin-order`, `section-*`, `update-bot`, `set-flags`, `delete-bot`, `abandon-work` |
| Shortcuts: Right panel, New chat, Stop generating, Commands, Approve/Reject card, Customize | `shortcuts-dialog.js` | settings page, `stop-chat` button, slash commands |
| Add menu, Dictate, Voice chat, Stop, Retry, Continue | `composer.js`, `composer-area.js` | `stage-file`, `resume`, `goal-control`, `schedules` |
| ~~New chat, Create Bot, Create group chat~~ restored | `palette.js`, `sidebar.js` | `create-bot`, `create-room` are served now |
| Inbox, switch surface, Settings, account, sign-in | `sidebar.js`, `palette.js`, `app.js` | `chat`, `inbox`, `engine-settings-*` |
| Edit Bot, Group settings, rename (restored, reduced); label, model picker, permission, working folder, notes, memory, usage, schedules, goal, todos, stop-work, task board, delegations (still removed) | `details-drawer.js` | `update-bot`, `update-room` are served now; the rest have no backend |
| Settings dialog and every page in it | `overlays*.js`, deleted settings modules | `engine-settings-*`, `set-prefs` |
| Phone page, IM page, cloud account | deleted modules | relay, cloud account store |
| Browser and Computer tabs, browser pane | `browser-pane.js` (deleted) | DS Bot's own backends |
| Search this group, memory notice | `header.js` | `group-search`, `memory-view` |

## Second layer

| Dead control / endpoint | Removed from | Endpoint fx-bot does not serve |
| --- | --- | --- |
| "Add reaction" button (still rendered) | `cells.js` `MessageTools` | `toggleReaction` |
| ~~Rename name field in the details panel~~ restored | `details-drawer.js` | `update-bot`, `update-room` are served now |
| More / New tab menu (`PanelMenu`) | `details-drawer.js` | `browser-*`, `terminal-*`, `workspace-*` |
| ~~Bot settings form and the settings view hosting it~~ restored, reduced to name/model/instructions | `details-drawer.js`, `bot-settings.js` | `updateBot` is served now |
| Group settings fields: name, members, admin (restored); notice, avatar, folder, approvals, background, schedule, delete (still removed) | `group-settings.js` | `updateRoom` is served now; the rest have no backend |
| Shortcuts: Switch Bot / Classic Agent, Open Inbox, Toggle Bot browser, Open memory, New chat, Settings, Stop generating, Customize button | `shortcuts-dialog.js`, `app.js` | no surface switch, inbox, browser, memory or settings backend |
| Workspace tabs: Files, Changes, Terminal | `right-panel-tabs.js` `buildWorkspaceTabs` | `workspace-*`, `terminal-*` |

Also restored with served backends: bot/group creation (`create-bot`,
`create-room`), bot edit (`update-bot`: name, model, instructions), group
edit (`update-room`: name, members, admin) and the details rename field. The
group's **who answers** control — Admin / Everyone / Chain — is unchanged,
posting `POST /api/groups/:name/mode` (`src/web.js`); `chain` now persists
as its own value. Delete for bots and groups is not served and not shown.

## Rule

A control fx-bot cannot serve is removed, not greyed out, and no "coming
soon" is left. Building the missing backends is a separate piece of work.
