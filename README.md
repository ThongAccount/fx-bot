# fx-bot — two libfx agents in one process

A small proof of concept. It runs a two-bot team (`chief` and `coder`) in **one
Node process** with [libfx](https://fx.sh/docs/lib), from **one config**, with
**one session store** and a small database that maps each `<group>/<bot>` pair to
its session id.

Today the team runs on a DeepSeek Harness server with one config folder per bot.
This repo tests the opposite design.

## What it proves

- Two durable agents in one process: one `createFxAgent()` call per bot, both
  created once at module scope (`src/agents.js`).
- The team is files in the repo: `bots/<name>.md` for instructions and
  `groups.json` for the groups. No secrets in the repo.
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
| `<FX_HOME>/bot/bot.db` | SQLite database with the bots, groups, session index and message log |
| `<FX_HOME>/bot/workspace/` | The files the bots read and write, unless `FX_WORK_DIR` says otherwise |

Database schema, four small tables:

| Table | Columns | Use |
| --- | --- | --- |
| `bots` | `name` | One row per bot file at startup |
| `groups` | `name` | One row per group in `groups.json` |
| `sessions` | `group_name`, `bot`, `session_id`, `created_at` | One row per group+bot; primary key `(group_name, bot)` |
| `messages` | `id`, `group_name`, `author`, `text`, `created_at` | The message log that the tools and `:history` read |

All SQL is behind `src/data.js`, with five functions: `getSessionId`,
`setSessionId`, `appendMessage`, `recentMessages`, `listGroups`. A comment there
lists what a server-backed version must add: transactions, safe concurrent
writers, and one writer per session.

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
| `FX_CONTEXT_WINDOW` | no | Context window libfx assumes for `FX_MODEL`. Default `64000`. |

The app does not read `.env` by itself (no extra dependency). Set the variables
in your shell, or use `node --env-file=.env src/index.js`.

The base URL goes in libfx's **custom provider** option:
`provider: { name: 'deepseek', baseUrl, models: { [model]: { contextWindow, supportsToolUse: true } } }`
plus `credentials: async () => ({ apiKey })`.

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

## Tools and safety

Both bots get the same six tools from `src/tools.js`:

| Tool | `idempotent` | What it does |
| --- | --- | --- |
| `post_to_group` | `false` | Write a short message into a group log. |
| `read_group_history` | `true` | Read the last messages of a group log. |
| `list_files` | `true` | List files under the workspace, depth 1 to 3, at most 200 entries. |
| `read_file` | `true` | Read one UTF-8 text file, cut at 64 KiB with a note. |
| `write_file` | `false` | Create or replace one file, parent folders included, at most 256 KiB. |
| `fetch_url` | `true` | GET one public http or https page, cut at 64 KiB, tags stripped. |

The workspace is `FX_WORK_DIR`, or `<FX_HOME>/bot/workspace` when that is
unset. It is created at startup. The file tools work nowhere else:

- An absolute path is refused.
- A path with `..` is refused.
- A path that resolves outside the workspace is refused.
- A path that leads outside through a symlink is refused. A link inside the
  workspace shows up as `link` in `list_files` and is not followed.
- A refused call returns `{"ok":false,"error":"..."}` to the model. It does
  not throw, so the turn goes on.

`fetch_url` sends GET only, waits 10 s, and reads at most 64 KiB. It refuses
`localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
`169.254.0.0/16`, `::1`, `fe80::/10` and any other loopback or link-local
address. It checks each redirect hop again, so a public URL cannot bounce to a
private one. It keeps no cookies and sends no headers from the model.

`write_file` returns who wrote what, for example
`{"ok":true,"path":"notes.md","by":"coder","message":"coder wrote notes.md"}`.

There is no shell, no command runner and no package install. Add one only as a
separate, narrow tool.

## REPL commands

| Command | What it does |
| --- | --- |
| `:list` | Show groups, bots, and whether a session exists. |
| `:post <group> <bot> <message>` | Send the message to that bot's session and stream the reply. |
| `:history <group> <bot>` | Print the stored conversation for that session. |
| `:help` | Show the commands. |
| `:quit` | Leave. |
| `<text>` | Send the text to the last group and bot. |

`Ctrl+C` closes the agents before the process exits.

The history comes from the `messages` table, because a libfx `checkpoint()` is
opaque bytes, not readable messages. Prompts are stored with the author
`you:<bot>` and replies with the bot name.

## What to try

1. `:post main chief Plan a small login page.` — a reply streams, and the
   `sessions` table gets a `wrun_...` id for `main/chief`.
2. `:post main chief Post the plan to the side group.` — chief calls
   `post_to_group`, and the message log gets a line in the `side` group.
3. `:post side coder Read the group history and start.` — coder calls
   `read_group_history` and sees chief's message.
4. `:history main chief` — your message and the reply, in order.
5. `:list`, then `:quit`, then `npm start` again and `:post main chief Continue.`
   — the same session id is reused and the bot remembers the earlier turn. The
   `<FX_HOME>/sessions` folder holds the conversation; `<FX_HOME>/bot/bot.db`
   holds the id.
6. `:post main coder List the workspace files.` — coder calls `list_files`
   and names what is there. An empty workspace lists nothing.
7. `:post main coder Write a file notes.md with one line: hello.` — coder
   calls `write_file`, and the result says `coder wrote notes.md`. The file is
   in `<FX_HOME>/bot/workspace/notes.md`.
8. `:post main coder Read notes.md.` — coder calls `read_file` and shows the
   line. Ask for `../../.bashrc` and it refuses, with `ok:false`.
9. `:post main chief Fetch example.com and summarise it.` — chief calls
   `fetch_url` and gives plain text. A `localhost` or `10.` address is
   refused.

## What we found

Tested with libfx 0.0.20 (seen with a local fake OpenAI-compatible server):

- **libfx checks the model id in the streamed answer.** If the answer's `model`
  field differs from the requested `FX_MODEL`, the turn ends with `ModelFailed`
  and a message like `requested model "deepseek-chat", but the server answered
  with "router-model"`. The custom-provider page does not mention this check.
  A router that rewrites the model id will hit it: set `FX_MODEL` to the id that
  the router echoes back.
- **libfx sends one extra model request after each turn**, for the session
  title: no tools, two messages. The API reference has `titleModel` for this,
  but the providers page does not say it happens by default.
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
- One `event` line per turn event, in order: `turn_start`, `text_delta`,
  `reasoning_delta`, `tool_start`, `tool_end`, `turn_end` with its stop reason,
  and `error` when a turn fails.
- One `tool args` line per tool call, read from the raw server stream: the tool
  name, `parsed=true` or `parsed=false`, and the arguments text exactly as the
  model sent it. Newlines show as `\n` so each call stays on one line.
- One `no tool call in this turn` line when a turn ends with no tool call. It
  names the model id and the `stream` value the request used.

What to look for:

- `stream=true` in the `request` line. `false` means the endpoint will not stream
  token by token.
- `tools=6` and the six tool names in the `body` line. No tools there means the
  request lost the `tools` field on the way. Some routers cut a long tool list;
  if the list is shorter than six, that is the cause.
- `tool_start` before `tool_end`, with the same name.
- `parsed=true` in every `tool args` line. `false` means the router or the model
  sent arguments that are not valid JSON.
- The model id in the `request` line matches `FX_MODEL`. A different id in the
  answer's `model` field ends the turn with `ModelFailed`; see "What we found".

## Test

```sh
npm test
```

The tests call no model and use no package beyond Node. They check `FX_HOME`
and `FX_WORK_DIR` resolution (default, env value, the refused values), the
SQLite session index across a reopen, the message log, all six tools with a
fake context, every path refusal (absolute, `..`, outside, symlink), the file
size limits, the web host guard before and after a redirect, and that the
debug logger writes nothing when `FX_DEBUG` is unset.

## Layout

```
bots/chief.md      chief's instructions
bots/coder.md      coder's instructions
groups.json        the groups
src/config.js      loads bots and groups from the repo
src/home.js        resolves FX_HOME and sets FX_SESSIONS_DIR
src/data.js        SQLite: bots, groups, session index, message log
src/durability.js  the one function to swap for a Postgres Workflow World
src/workdir.js     FX_WORK_DIR and the path guard for every file tool
src/web.js         the host guard, HTML to text, and the capped GET
src/tools.js       the six tools both bots share
src/debug.js       FX_DEBUG=1 output: request, events, raw tool arguments
src/agents.js      the two module-scope agents
src/index.js       the stdin REPL
test/              dependency-free checks with node:test
```

`.env` and `node_modules` are not committed. The app writes nothing else into
the repo.
