# fx-bot — two libfx agents in one process

A small proof of concept. It runs a two-bot team (`chief` and `coder`) in **one
Node process** with [libfx](https://fx.sh/docs/lib), from **one config file**,
with **one session store** and an index that maps each `<group>/<bot>` pair to its
session id.

Today the team runs on a DeepSeek Harness server with one config folder per bot.
This repo tests the opposite design.

## What it proves

- Two durable agents in one process: one `createFxAgent()` call per bot, both
  created once at module scope (`src/agents.js`).
- One config for the team: `src/bots.js` holds the groups, the bots and their
  instructions.
- Sessions survive a restart: `local()` keeps them in files, and
  `data/index.json` keeps the `wrun_...` id for each group+bot, so a later
  prompt reopens the same conversation.
- Cross-group work: the `post_to_group` and `read_group_history` tools write and
  read a per-group log under `data/groups/`.
- A single storage seam: change `openDurability()` in `src/durability.js` to a
  Postgres Workflow World (`world()` from `libfx/durable-world`) and the rest of
  the app stays the same.

## Requirements

- Node.js `^20.19.0 || >=22.12.0` (the range libfx 0.0.20 needs). Node 22.12 or
  later is recommended.
- An OpenAI-compatible chat server, for example DeepSeek at
  `https://api.deepseek.com/v1`.

`libfx` is pinned to exactly `0.0.20` in `package.json`.

## Install

```sh
npm install
```

## Environment variables

Copy `.env.example` to `.env` and fill it in, or set the variables in your shell.

| Variable | Needed | Meaning |
| --- | --- | --- |
| `FX_MODEL` | yes | Model id the server serves, for example `deepseek-chat`. |
| `OPENAI_BASE_URL` | yes | OpenAI-compatible base URL. HTTPS, or HTTP on `localhost`. libfx calls `{baseUrl}/chat/completions`. |
| `OPENAI_API_KEY` | yes | Key for that server. |
| `FX_SESSIONS_DIR` | no | Where libfx `local()` keeps session files. Default `./.fx-sessions`. |
| `FX_CONTEXT_WINDOW` | no | Context window libfx assumes for `FX_MODEL`. Default `64000`. |

The app does not read `.env` by itself (no extra dependency). Set the variables
in your shell, or use `node --env-file=.env src/index.js`.

The base URL goes in libfx's **custom provider** option, not `apiKey` alone:
`provider: { name: 'deepseek', baseUrl, models: { [model]: { contextWindow, supportsToolUse: true } } }`
and `credentials: async () => ({ apiKey })`.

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
npm start
```

Windows, cmd.exe:

```bat
set FX_MODEL=deepseek-chat
set OPENAI_BASE_URL=https://api.deepseek.com/v1
set OPENAI_API_KEY=sk-...
npm start
```

On Windows libfx uses its WebAssembly fallback, because the native addon is not
built for Windows. Some Node versions need the flag
`node --experimental-wasm-jspi src/index.js` for that fallback. If you see an
error about JSPI or about no available backend, run the app with that flag:

```bat
node --experimental-wasm-jspi src/index.js
```

## REPL commands

| Command | What it does |
| --- | --- |
| `:list` | Show groups, bots, and whether a session exists. |
| `:post <group> <bot> <message>` | Send the message to that bot's session and stream the reply. |
| `:history <group> <bot>` | Print the stored conversation for that session. |
| `:help` | Show the commands. |
| `:quit` | Leave. |
| `<text>` | Send the text to the last group and bot. |

The history comes from our own log in `data/history/`, because a libfx
`checkpoint()` is opaque bytes, not readable messages.

## What to try

1. `:post main chief Plan a small login page.` — a reply streams, and
   `data/index.json` gets a `wrun_...` id for `main/chief`.
2. `:post main chief Post the plan to the side group.` — chief calls
   `post_to_group`, and `data/groups/side.jsonl` gets a line.
3. `:post side coder Read the group history and start.` — coder calls
   `read_group_history` and sees chief's message.
4. `:history main chief` — your message and the reply, in order.
5. `:list`, then `:quit`, then `npm start` again and `:post main chief Continue.`
   — the same session id is reused and the bot remembers the earlier turn. The
   `.fx-sessions` folder holds the conversation; `data/index.json` holds the map.

## Test

```sh
npm test
```

`test/poc.test.js` calls no model. It checks that the index maps a group+bot to
one stable session id, and that both tools work with a fake context.

## Layout

```
src/agents.js      the two module-scope agents, built from one config
src/bots.js        groups, bot names and instructions
src/durability.js  the one function to swap for a Postgres Workflow World
src/store.js       index file, history log, group log
src/tools.js       post_to_group and read_group_history
src/index.js       the stdin REPL
test/poc.test.js   dependency-free checks with node:test
```

`data/`, `.fx-sessions/` and `.env` are not committed.
