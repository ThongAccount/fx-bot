# The web window, screen by screen

fx-bot serves the DS-Bot window at `/`. The window speaks one channel,
`POST /api/bot` plus `api/bot/feed` and `api/bot/session`, and
`src/dscompat.js` answers it from the fx-bot SQLite store and the libfx agents.
Most of the window's endpoints have no answer in fx-bot: there is no DS Bot
backend, no DeepSeek Harness session and no relay.

**21 screens: 5 work, 4 work in part, 12 are broken.**

| Screen | State | Why |
| --- | --- | --- |
| Bots list | works | `state.bots` from the `bots` table |
| Group list | works | `state.rooms` from the `groups` table |
| Group chat | works | `room-chat` merges `messages` rows |
| Bot chat | works | `api/bot/session` from the `dm-<bot>` rows |
| Composer and send | works | `send` runs the libfx agents |
| Bot detail panel | part | name, model, groups, colour work; the notes tab needs `memory-view` |
| Tool cards | part | only DS Bot "bot tools" draw a card; file tools stay hidden |
| Avatars | part | colour circles work; the avatar library and import need `avatar-*` |
| Themes and language | part | the default theme and the locale packs apply; a change needs `set-prefs` |
| Settings, and every section in it | broken | reads `engine-settings-list`, `providers`, `bot-models`, `secrets`, `privacy`, `feedback`, `about`; writes `set-prefs` |
| Scheduled tasks | broken | `schedules`, `schedule-create`, `schedule-run` need DS Bot's scheduler |
| Phone and relay | broken | `phone-*` needs DS Bot's relay and a paired phone |
| IM (WeChat, Telegram, mail) | broken | `im-*`, `mail-*` need DS Bot's relay |
| Browser | broken | `browser-*` needs DS Bot's own browser and its session |
| Computer use | broken | `computer-*` needs the desktop app and DeepSeek Harness |
| Connectors | broken | `connector-*` needs DS Bot's connector store |
| Usage and quota | broken | `usage`, `run-stats`, `local-agent-quota` need per-turn token accounting fx-bot does not keep |
| Uploads | broken | `stage-file`, `stage-image` need an attachment store |
| Unread counts | broken | `state.bots[].unread` is always 0: fx-bot keeps no read markers |
| Multi-part history | broken | `state.parts` is empty: fx-bot keeps one row per message, not DSH parts |
| Stop and steer | broken | `stop-chat` answers true but the turn runs on; steer needs `bot-steer-queue` |
| `/` slash commands | broken | `session-commands` needs the harness command table |

## Broken item, one line each

- **Settings** — every page is read from `engine-settings-list` and written by
  `engine-settings-mutate`; fx-bot stores no such settings, and appearance and
  language would need `set-prefs`, which is not served.
- **Scheduled tasks** — fx-bot has no timer and no scheduler table.
- **Phone and relay** — there is no relay, no pairing and no mobile channel.
- **IM** — the IM pages drive DS Bot's relay accounts; fx-bot has no such login.
- **Browser** — the window draws a browser pane for DS Bot's own WebContentsView,
  which the desktop app provides; there is none in a plain web page.
- **Computer use** — needs the desktop app, its permissions and DeepSeek Harness.
- **Connectors** — DS Bot's connector store and sign-in flows do not exist here.
- **Usage** — fx-bot keeps no token counts, so there is nothing to chart.
- **Uploads** — no attachment store; only text sends.
- **Unread counts** — no read markers are kept, so every count is 0.
- **Multi-part history** — one row per message; the window's part list stays empty.
- **Stop and steer** — a libfx turn cannot be cancelled from here, so Stop is a
  no-op, and there is no steer queue.
- **Slash commands** — the harness owns that command table.

## What was removed, and why

Each of these is gone from this tree, and a user can no longer reach it.

- `src/dscompat.js`: the `session-page`, `set-prefs`, `session-model`,
  `session-permissions`, `session-controls` and `session-feedback` answers. No
  working screen reads them, and fx-bot cannot fill them. `stop-chat` is kept
  because the chat screen's Stop button calls it; it does nothing.
- `web/ds-bot/src/client/sidebar.js`: the account launcher (Usage, Models and
  API keys, Connectors, Scheduled tasks, Settings, Sign in), the plugin button,
  the update button and the inbox rows. They only led to empty screens.
- `web/app/ui/src/app.js`: the Settings gear in Classic Agent mode; the
  `hasSurface`, `hasBrowser`, `hasInbox`, `hasMemory` and `hasGroupSearch`
  shortcuts-availability flags are turned off, so those shortcuts do nothing.
- `web/ds-bot/src/client/palette.js`: the Inbox, switch surface, browser, new
  section and Settings rows.
- `web/ds-bot/src/client/shortcuts-model.js`: `settings` gains a
  `requiresSettings` flag, so Cmd/Ctrl+, stops opening an empty Settings.
- Four vendored files that nothing in this build imports: `team-actions.js`
  (a re-export shim), `cloud-auth-issuer.js` and `remote-endpoints.js` (DS Bot
  relay and phone), `dsh-primitives-shims.js` (a DeepSeek Harness build shim).
  The Apache headers of the files that stay are untouched.

## What was kept, and why

- `stop-chat`: the chat screen calls it, and a removed answer would show an
  error on Stop.
- The Settings dialog, phone, IM, browser, computer, connectors and usage code:
  it is still in the tree, but no button, menu row or shortcut opens it. Removing
  the vendored modules would mean editing hundreds of files with cross-imports,
  and none of them is reachable from the screens that work. The build still
  splits them into lazy chunks.
- The `bot/not-found` answer for every other endpoint: a screen that finds a way
  in gets a plain error in its own toast, not a crash.
