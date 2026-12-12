# fx-bot — a small bot team in one process

A small proof of concept. It runs a bot team in **one Node process** with
[libfx](https://fx.sh/docs/lib), with **one session store** and one SQLite file
that holds the bots, the groups, the sessions, the message log and the memories.
The bots manage the team themselves with tools: they create bots, create groups,
add members and save notes.

## What it proves

- One durable agent per bot in one process, all created once at module scope
  (`src/agents.js`), plus an agent created on first use for a bot added later.
- The team lives in SQL, not in repo files. `bots`, `groups` and
  `group_members` are tables. A seed in `src/seed.js` writes the first team once,
  on the first run, when there is no bot yet.
- A bot's own model is used for its turns, through the session options. A bot
  with no model follows `FX_MODEL`. An edited bot takes effect on its next turn,
  with no restart.
- Sessions survive a restart: libfx `local()` keeps them in
  `<FX_HOME>/sessions`, and a SQLite row keeps the `wrun_...` id for each
  group+bot, so a later prompt reopens the same conversation.
- Cross-group work: `post_to_group` and `read_group_history` write and read the
  message log in the same database.
- Two seams for a bigger system: `openDurability()` in `src/durability.js` for a
  Postgres Workflow World, and `src/data.js` for a real SQL server.

## Requirements

- Node.js 24 or later. The app uses `node:sqlite`, which is built into Node 24
  and needs no package. libfx 0.0.20 itself needs `^20.19.0 || >=22.12.0`, and
  `package.json` pins it to exactly `0.0.20`.
- An OpenAI-compatible chat server, for example DeepSeek at
  `https://api.deepseek.com/v1`.

## Install

```sh
npm install
```

## FX_HOME

The app resolves home at startup, the way the fx CLI does:

- `FX_HOME` set: use that folder. It must be absolute. The app refuses a
  relative path, `/`, and the home folder itself.
- `FX_HOME` unset or blank: use `~/.fx`.

The app creates `FX_HOME` when it is missing. libfx does not read `FX_HOME`
itself; without help it puts sessions in `$TMPDIR/libfx/sessions`. So the app
sets `FX_SESSIONS_DIR` to `<FX_HOME>/sessions` before it creates the agents,
unless you set `FX_SESSIONS_DIR` yourself, and creates that folder too.

Everything the app writes lives under `FX_HOME`, outside the repo:

| Path | What it holds |
| --- | --- |
| `<FX_HOME>/sessions/` | libfx session files, through `local()` |
| `<FX_HOME>/bot/bot.db` | SQLite database: bots, groups, members, session index, messages, memories |
| `<FX_HOME>/bot/workspace/` | The files the bots read and write, unless `FX_WORK_DIR` says otherwise |

Database schema:

| Table | Columns | Use |
| --- | --- | --- |
| `bots` | `name` (PK), `instructions`, `model`, `created_at`, `updated_at` | One row per bot. `model` null means `FX_MODEL`. |
| `groups` | `name` (PK), `admin_bot`, `reply_mode`, `created_at` | One row per group. `reply_mode` is `admin` or `all`. |
| `group_members` | `group_name`, `bot`, `joined_at`, PK `(group_name, bot)` | Who is in a group. No cap on members. |
| `memories` | `id`, `bot`, `group_name`, `text`, `tags`, `created_at` | The notes. `group_name` null means private to that bot. |
| `sessions` | `group_name`, `bot`, `session_id`, `created_at`, PK `(group_name, bot)` | The `wrun_...` id per group+bot. |
| `messages` | `id`, `group_name`, `author`, `text`, `turn_id`, `created_at` | The group log that the tools and `:history` read. `turn_id` groups the rows of one turn. |
| `group_tool_calls` | `id`, `group_name`, `bot`, `turn_id`, `name`, `args`, `ok`, `created_at` | One row per tool call: the name, the arguments cut at 1000 chars, and `ok`. Never a result. |

The column is `group_name`, not `group`, because `group` is a SQL keyword.

All SQL is behind `src/data.js`. A comment there lists what a server-backed
version must add: transactions, safe concurrent writers, and one writer per
session.

## Environment variables

Copy `.env.example` to `.env` and fill it in, or set the variables in your shell.

| Variable | Needed | Meaning |
| --- | --- | --- |
| `FX_MODEL` | yes | Model id the server serves, for example `deepseek-chat`. |
| `OPENAI_BASE_URL` | yes | OpenAI-compatible base URL. HTTPS, or HTTP on `localhost`. libfx calls `{baseUrl}/chat/completions`. |
| `OPENAI_API_KEY` | yes | Key for that server. |
| `FX_HOME` | no | Home folder in place of `~/.fx`. Must be absolute. |
| `FX_SESSIONS_DIR` | no | Where libfx `local()` keeps sessions. Default `<FX_HOME>/sessions`. |
| `FX_WORK_DIR` | no | The one folder the file tools may touch. Must be absolute. Default `<FX_HOME>/bot/workspace`. |
| `FX_CONTEXT_WINDOW` | no | Context window libfx assumes for each model. Default `64000`. |
| `FX_WEB_PORT` | no | Port for the web UI. Default `3000`. |
| `FX_WEB_HOST` | no | Address the web server listens on. Default `0.0.0.0`. |

The app does not read `.env` by itself (no extra dependency). Set the variables
in your shell, or use `node --env-file=.env src/index.js`.

The base URL goes in libfx's **custom provider** option:
`provider: { name: 'deepseek', baseUrl, modelDefaults: { contextWindow, supportsToolUse: true } }`
plus `credentials: async () => ({ apiKey })`. The defaults cover every model id,
so a bot's own model needs no rebuild. Verified with libfx 0.0.20: a session
model that is not listed anywhere is accepted.

## Run

Linux, macOS, or a WSL shell:

```sh
export FX_MODEL=deepseek-chat
export OPENAI_BASE_URL=https://api.deepseek.com/v1
export OPENAI_API_KEY=sk-...
npm start
```

Windows, PowerShell:

```powershell
$env:FX_MODEL="deepseek-chat"
$env:OPENAI_BASE_URL="https://api.deepseek.com/v1"
$env:OPENAI_API_KEY="sk-..."
$env:FX_HOME="$HOME\.fx"
npm start
```

Windows, cmd.exe:

```bat
set FX_MODEL=deepseek-chat
set OPENAI_BASE_URL=https://api.deepseek.com/v1
set OPENAI_API_KEY=sk-...
set FX_HOME=%USERPROFILE%\.fx
npm start
```

On Windows libfx uses its WebAssembly fallback, because the native addon is not
built for Windows. Alpine Linux also uses WebAssembly, because it uses musl and
the native addon needs glibc. Some Node versions need the flag
`node --experimental-wasm-jspi src/index.js` for that fallback. If you see an
error about JSPI or about no available backend, run the app with that flag:

```bat
node --experimental-wasm-jspi src/index.js
```

## Web UI

The same team has a small local web page. It uses the same database through
`src/data.js`, so the REPL and the web share bots, groups, messages and notes.
The REPL stays for admin work: create and delete bots and groups, edit
instructions, and read a bot's full history.

```sh
npm run web
# or
FX_WEB_PORT=3000 node src/web.js
```

Then open `http://localhost:3000`. The first start builds the interface once
(about ten seconds); later starts reuse `web/dist`. `npm run build:web` rebuilds
it by hand, and `FX_WEB_SKIP_BUILD=1` skips the check.

`/` is the vendored DS-Bot window (see "Vendored interface" below), served on
fx-bot's own data. `/simple` is the first plain page: `public/index.html`,
`public/app.css` and `public/app.js`, with no build step and no dependency.

What you see:

- a narrow icon rail on the left, one round avatar per group, the active one
  lifted, and a `+` button at the top
- the chat: the group name and its member avatars at the top, the log, then a
  rounded composer. Your messages sit on the right, bot replies on the left,
  with the bot name and a small avatar. Tool calls show as one muted line under
  the reply that made them, with `ok` or `refused`.
- a right panel when you click a member avatar: the bot's name, model, groups
  and notes

Type `@name` in the composer to call one bot. Without a mention the group's
reply mode decides: `admin` calls the admin, `all` asks `This calls N bots.
Send?` first, as the REPL does. The reply-mode chip at the top right switches
between `admin` and `all`.

Avatars are a coloured circle with the first letter of the name, from a fixed
palette. There are no image files, no dark mode, no login and no WebSocket.

| Route | What it does |
| --- | --- |
| `GET /api/state` | Bots, groups, members, reply modes and unread counts. |
| `GET /api/groups/<g>/messages?before=&limit=` | One page of the log, oldest first, tool calls merged in time order. `before` is a message id, `limit` is 1 to 200 (default 60). |
| `POST /api/groups/<g>/messages` | Body `{text, bot?}`. Answers as server-sent events: one `reply` event per bot as it finishes, then `done`. |
| `GET /api/bots/<b>` | One bot: model, instructions, groups and notes. |
| `POST /api/groups/<g>/mode` | Body `{mode}`: `admin`, `all` or `chain` (`chain` is stored as `all`). |
| `POST /api/bot` | The vendored window's channel: body `{endpoint, payload}`, answer `{ok, value}` or `{ok:false, error:{code, message}}`. |
| `GET /api/bot/feed` | Server-sent events: `hello`, then `room` when a group changes. |
| `GET /api/bot/session?id=` | Server-sent events: one `frame` with a snapshot of a bot chat, then later events. |

A bad group, bot, body or mode gets a JSON error with a 4xx status and no
stack trace. Unread counts in the plain page are kept in the server's memory:
they mean "new since this page opened", not a stored read marker.

## Vendored interface

`web/app/ui` and `web/ds-bot` are the DS-Bot desktop window and its shared
client code, copied from [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot)
at commit `e91c9f1643ae0c48e9bf531034e23c7e5bdf3f20`. DS Bot is Copyright 2026
Fei2411 and the DS Bot contributors, Apache License 2.0: the license and notice
are in `web/vendor/`. Those files are changed, not the originals. This project
is not DS Bot and is not made by DeepSeek.

What changed in the copied code:

- the window's own channel (`api/bot`, `api/bot/feed`, `api/bot/session`) is
  answered by `src/dscompat.js` from the SQLite store and libfx agents, in
  place of DS Bot's backend and DeepSeek Harness sessions
- the DeepSeek Harness interface packages it imported are replaced by local
  shims in `web/compat/`; the desktop app, mobile app, relay, telemetry,
  settings, plugins and Deep View are not copied or not run
- the wordmark and window title say `fx-bot`, and the page is served at `/`
  next to the plain page at `/simple`

Core screens on fx-bot data: the bot list, the group list, the group chat with
your messages and bot replies, the composer, sending to a group or to one bot,
live refresh over the feed, and a bot's own chat with tool-call cards. Settings,
scheduled tasks, phone, IM, browser and computer use are placeholders: they
show the window's own UI and cannot change fx-bot.

One bot chat is stored as the group `dm-<bot>`, created on first send, so the
REPL sees the same rows. A send from a bot chat goes to that bot alone.

## Tools

Every bot gets the same ten tools from `src/tools.js`:

| Tool | `idempotent` | What it does |
| --- | --- | --- |
| `post_to_group` | `false` | Write a short message into a group log. |
| `read_group_history` | `true` | Read the last messages of a group log. |
| `list_files` | `true` | List files under the workspace, depth 1 to 3, at most 200 entries. |
| `read_file` | `true` | Read one UTF-8 text file. Default 16 KiB, at most 64 KiB, with a note when cut. |
| `write_file` | `false` | Create or change one file. `replace` by default, `append` on request. At most 256 KiB. |
| `fetch_url` | `true` | GET one public http or https page. Default 16 KiB, tags stripped. |
| `manage_bot` | `false` | `list`, `create` and `update` bots. |
| `manage_group` | `false` | `list`, `create`, `add_member`, `remove_member`, `set_admin`, `set_reply_mode`. |
| `remember` | `false` | Save one note, private or shared with the group. At most 4 KiB. |
| `recall` | `true` | Read your own notes and the notes shared with your group, newest first. At most 8 KiB. |

A refused call returns `{"ok":false,"error":"..."}` to the model. It does not
throw, so the turn goes on. Reading a log or a file is safe; a write, a group
change or a new bot is not, and those tools say `idempotent: false`.

## Bots, groups and admin

- A group has one admin bot and any number of members.
- `main` starts with `chief` as admin, and `coder` as a member.
- Any bot may `create` a group. The caller becomes the admin, unless `bot` names
  another bot. The admin joins at once.
- Every other group action needs that group's admin: `add_member`,
  `remove_member`, `set_admin`, `set_reply_mode`. Any other bot gets
  `only the admin of <group> can do that`.
- `set_admin` makes another bot the admin, and adds it to the group if needed.
  The old admin can then only read.
- A new bot starts with no model, so it follows `FX_MODEL`. `manage_bot` with
  `model` gives it its own. `model: null` clears it again.
- Reply mode: `admin` means one bot answers (the admin). `all` means every
  member answers, one after another, but only after you type `yes`. `chain` is
  another name for `all`; the tables always hold `all`, and `:groups` and
  `:list` show `all`.
- Every reply of a turn shares one turn id (`turn_id` in `messages` and in
  `group_tool_calls`), so a reply can read the earlier replies of the same turn.
- The reply mode decides only who replies, not what a reply can read. The block
  below is on in every mode, with no flag to turn it off.

## What a bot sees in a turn

Every reply gets one short block at the top of its prompt, in every mode: `admin`,
`all`, a `:post <group> <bot> <message>` straight to one bot, and the plain
`<text>` path. It holds only what the earlier replies of the same turn said and
called: a reply cut at 2000 chars, and one line per tool call with the name, the
arguments cut at 300 chars and `ok` or `refused`.

A turn with one bot has no earlier rows, so it gets no block. A bot that replies
first in its turn gets no block. A bot that replies after another bot's reply,
in any mode, gets the block.

The earlier bots do not get its reply, and a tool result never goes into the
block: no file contents, no web page text, no error text. Each bot still reads
its own tool results as usual.

```
[group lab, turn t1a2b3c4]
Earlier in this turn:
- chief: plan.md is written. coder, check the login page.
  called write_file({"path":"plan.md","content":"# Plan\n"}) -> ok
  called read_file({"path":"../secret"}) -> refused
```

Then one blank line, then your message exactly as you typed it. The block
appears once, at the top. The whole block stops at 4 KiB: it keeps the latest
bots' entries and adds `(earlier entries cut)` when something had to go.

## Safety

The workspace is `FX_WORK_DIR`, or `<FX_HOME>/bot/workspace` when that is unset.
The file tools work nowhere else:

- An absolute path is refused.
- A path with `..` is refused.
- A path that resolves outside the workspace is refused.
- A path that leads outside through a symlink is refused. A link inside the
  workspace shows up as `link` in `list_files` and is not followed.

`fetch_url` sends GET only, waits 10 s, and reads at most 16 KiB. It refuses
`localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
`169.254.0.0/16`, `::1` and `fe80::/10`. It also looks up the host name and
refuses it when any answer is private. It rejects the short numeric forms too,
so `2130706433`, `127.1`, `0x7f.0.0.1` and `0177.0.0.1` are all refused. It
checks every redirect hop again, and keeps no cookies.

There is no shell, no command runner and no package install. Add one only as a
separate, narrow tool.

## REPL commands

| Command | What it does |
| --- | --- |
| `:list` | Bots, groups, each admin and reply mode, members, and whether a session exists. |
| `:bots` | The bots and their models. |
| `:groups` | The groups, their admin, reply mode and members. |
| `:post <group> <message>` | Send to the group: the admin, or every member after `yes` in `all` mode. The mode picks the bots; the block is the same in every mode. |
| `:post <group> <bot> <message>` | Send straight to one bot's session. |
| `:history <group> <bot>` | Print the stored conversation, then one short line per tool call. |
| `:memory <bot> [query]` | The bot's notes plus the notes shared with its group. |
| `:newbot <name>` | Create a bot with default instructions and no model. |
| `:newgroup <name>` | Create a group with the last bot as admin. |
| `:add <group> <bot>` | Add a bot to a group. No cap on members. |
| `:remove <group> <bot>` | Remove a bot from a group. |
| `:mode <group> admin\|all\|chain` | Change the group reply mode. `chain` is the same as `all`. |
| `:admin <group> <bot>` | Make a member the group admin. |
| `:rmbot <bot>` | Delete a bot, after `yes`. |
| `:rmgroup <group>` | Delete a group and its log, after `yes`. |
| `:help` | Show the commands. |
| `:quit` | Leave. |
| `<text>` | Send the text to the last group and bot. |

A bot name in the second place of `:post` makes it a direct call. Otherwise the
rest is the message.

These commands act as you, not as a bot, so they skip the admin rule that
`manage_group` enforces for the bots. Each one prints one line: what changed, or
why it refused.

- `:remove` refuses the last member of a group, and refuses the admin until
  another bot is the admin.
- `:admin` needs a bot that is already a member. Use `:add` first.
- `:rmbot` and `:rmgroup` ask for `yes` first, and print what goes: members,
  sessions, messages and notes. A group delete takes its message log and its
  sessions rows too. A bot delete keeps its libfx session files under
  `FX_HOME/sessions` on purpose: the files are not rows, and removing a bot
  should not delete the record of its old conversations by hand.
- `:rmbot` refuses a bot that is the admin of a group, because the group would
  have no admin. Set a new admin first.

`Ctrl+C` closes the agents before the process exits.

The history comes from the `messages` table, because a libfx `checkpoint()` is
opaque bytes, not readable messages. Prompts are stored with the author
`you:<bot>` and replies with the bot name.

## What to try

1. `:list` — the seed team: `chief` is the admin of `main`, `coder` is a member.
2. `:post main Plan a small login page.` — in `admin` mode only chief answers.
3. `:post main coder Plan a small login page.` — a direct call to coder.
4. `:newbot writer`, then `:add main writer` — three members, straight away.
   `:post main Ask chief to add writer to main.` does the same through the
   tools, with chief calling `manage_group add_member`.
5. `:post main Ask coder to make side a group with reply mode all.` — the
   admin rule refuses coder until you name the right group.
6. `:post main Remember that the deadline is Friday, shared with the group.` —
   `remember` saves it, and `:memory coder Friday` shows it.
7. `:post main coder Append a line to notes.md.` — `write_file` with `append`,
   and the result says `coder appended to notes.md`.
8. `:post main Fetch example.com and summarise it.` — plain text comes back.
   Ask for `localhost` and it refuses.

## What we found

Tested with libfx 0.0.20 (seen with a local fake OpenAI-compatible server):

- **libfx checks the model id in the streamed answer.** If the answer's `model`
  field differs from the requested one, the turn ends with `ModelFailed` and a
  message like `requested model "deepseek-chat", but the server answered with
  "router-model"`. A router that rewrites the model id will hit it: set the
  bot's model to the id that the router echoes back.
- **libfx sends one extra model request after each turn**, for the session
  title: no tools, two messages. The API reference has `titleModel` for this,
  but the providers page does not say it happens by default.
- **A session model and session instructions work.** `agent.session(id, {
  model, instructions })` changes the model and the system prompt for that
  turn, and the provider needs no list of model ids when it sets
  `modelDefaults`.
- The rest matched the docs: requests go to `{baseUrl}/chat/completions`,
  `provider: { name, baseUrl, models }` with `credentials()` for the key,
  session ids are `wrun_` plus 26 characters, and a turn streams `text_delta`,
  `tool_start` and `tool_end`.

## Debug one run: `FX_DEBUG=1`

Set `FX_DEBUG=1` to see what the app sends to the endpoint and what comes back.
Debug lines go to stderr with a `[debug]` prefix, so the normal reply on stdout
stays the same. With the variable unset, nothing extra is printed.

```sh
FX_DEBUG=1 npm start
```

What it prints:

- One `request` line per model request: the URL path, the model id, the `stream`
  value, the number of tools and messages.
- One `body` line: the request JSON without the API key, with each tool cut to
  its name. Long bodies stop after 6000 characters.
- One `event` line per turn event, in order: `turn_start` (with the bot and its
  model), `tool_start`, `tool_end`, `turn_end` with its stop reason, bot and
  model, and `error` when a turn fails.
- One `text_delta count=... chars=...` line per turn, and the same for
  `reasoning_delta`. The streamed text is counted, not printed token by token,
  so a 5000 character answer adds one line, not a thousand.
- One `memory` line when `remember` or `recall` runs, with the bot, the group
  and the size or the count.
- One `bot` line when `manage_bot` creates or updates a bot.
- One `tool args` line per tool call, read from the raw server stream: the tool
  name, `parsed=true` or `parsed=false`, and the arguments text exactly as the
  model sent it. Newlines show as `\n` so each call stays on one line.
- One `no tool call in this turn` line when a turn ends with no tool call.

What to look for:

- `stream=true` in the `request` line. `false` means the endpoint will not stream
  token by token.
- `tools=10` and the ten tool names in the `body` line. No tools there means the
  request lost the `tools` field on the way.
- `tool_start` before `tool_end`, with the same name.
- `parsed=true` in every `tool args` line. `false` means the router or the model
  sent arguments that are not valid JSON.
- The model id in the `request` line matches the bot's model, or `FX_MODEL` for
  a bot with none. A different id in the answer's `model` field ends the turn
  with `ModelFailed`; see "What we found".

## Test

```sh
npm test
```

The tests call no model and use no package beyond Node. They check `FX_HOME`
and `FX_WORK_DIR` resolution, the SQLite session index across a reopen, the
message log, bots, groups, members and memories in SQL, the seed once only,
admin enforcement for every group action, the user's own team commands, the
reply order, the chain turn with a stub prompt, the turn block and its 4 KiB
cut, the `turn_id` migration of an old database, the reply-mode rule, the ten
tools with a fake context, every path refusal, the file size limits, the web host
guard before and after a redirect and by DNS answer, the numeric IP forms, the
web routes and their JSON errors, the SSE stream with one reply event per bot,
the log merge of messages and tool calls, and that the debug logger writes
nothing when `FX_DEBUG` is unset.

## Layout

```
src/home.js        resolves FX_HOME and sets FX_SESSIONS_DIR
src/data.js        SQLite: bots, groups, members, sessions, messages, memories
src/seed.js        the first-run team, written only when there is no bot
src/team.js        the model and session options for one turn
src/reply.js       which bots answer, in what order, and the "all" question
src/context.js     the turn context block a bot gets at the top of its prompt
src/turn.js        runs a chain turn: one turn id, the bots one after another
src/durability.js  the one function to swap for a Postgres Workflow World
src/workdir.js     FX_WORK_DIR and the path guard for every file tool
src/net.js         the host guard, HTML to text, and the capped GET
src/tools.js       the ten tools every bot shares
src/debug.js       FX_DEBUG=1 output: request, events, raw tool arguments
src/agents.js      one agent per bot, created once or on first use
src/engine.js      one web turn: the bots in order, each reply yielded at once
src/web.js         the HTTP server, the JSON routes and the SSE stream
public/            the page: one index.html, one app.css, one app.js
src/manage.js      the user's :add, :remove, :mode, :admin, :rmbot, :rmgroup
src/index.js       the stdin REPL
test/              dependency-free checks with node:test
```

`.env` and `node_modules` are not committed. The app writes nothing else into
the repo. There are no bot or group files to edit: change them with the tools,
or with `:newbot`, `:newgroup`, `:add`, `:remove`, `:mode`, `:admin`, `:rmbot`
and `:rmgroup`.
