# fx-bot — a bot team in one Node process

fx-bot runs a team of long-lived bots in **one Node process**, on
[libfx](https://fx.sh/docs/lib) and a **local SQLite store**. The bots create
bots, create groups, add members and save notes with tools.

The model is any **OpenAI-compatible router endpoint**. The team runs on NVIDIA
NIM behind their key-rotating passthrough, so `OPENAI_BASE_URL` points at that
passthrough and `OPENAI_API_KEY` carries the key it accepts.

## Two ways in

- **The web window** at `http://localhost:3000`. The real DS-Bot window (see
  below), on fx-bot's own data.
- **The REPL**, `npm start`. Admin work: create and delete bots and groups, edit
  instructions, read a bot's history. The REPL and the window share the same
  SQLite rows.

## The web window

`/` is the DS-Bot desktop window, vendored from
[Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot) at commit
`e91c9f1643ae0c48e9bf531034e23c7e5bdf3f20`, under Apache License 2.0. Our copy
**has changes**. DS Bot's backend and DeepSeek Harness are removed and replaced
by fx-bot's own channel in `src/dscompat.js`; the interface packages it imported
are local shims in `web/compat/`. DS Bot's LICENSE and NOTICE are kept in
`web/vendor/`. This project is **not** DS Bot, is **not** made by DeepSeek, and
is not affiliated with either.

`/simple` is the first small page: one `public/index.html`, one `app.css`, one
`app.js`, no build step.

The window shows only what fx-bot can fill: the bot list, the group list, the
group and bot chats, the composer, `@name`, and a read-only bot panel. Every
control with no data or backend behind it is removed, and
[`docs/web-ui-status.md`](docs/web-ui-status.md) lists each one with the reason.
There is no Settings, phone, IM, browser, computer, usage or account screen.

## Run

```sh
npm install
export FX_MODEL=<model id the router serves>
export OPENAI_BASE_URL=https://<router>/v1
export OPENAI_API_KEY=<key>
npm run web          # http://localhost:3000
npm start            # the REPL
```

The web window listens on the loopback address by default, so only this
machine can open it. To use it from another machine on the same network,
give `--host 0.0.0.0`: `npm run web -- --host 0.0.0.0` or
`node src/web.js --host 0.0.0.0`. The flag wins over `FX_WEB_HOST` when
both are given. At start-up the server prints the address it listens on
and, for `0.0.0.0` or `::`, the LAN address of this machine.

> **Warning:** `--host 0.0.0.0` (and `::`) exposes the UI to the whole
> local network: anyone on it can open the window and use the bots. Use
> it only on a network you trust.

| Variable | Needed | Meaning |
| --- | --- | --- |
| `FX_MODEL` | yes | Model id the router serves. |
| `OPENAI_BASE_URL` | yes | OpenAI-compatible base URL. HTTPS, or HTTP on `localhost`. libfx calls `{baseUrl}/chat/completions`. |
| `OPENAI_API_KEY` | yes | Key for that router. |
| `FX_HOME` | no | Home folder in place of `~/.fx`. Must be absolute. |
| `FX_WEB_PORT` | no | Port for the web window. Default `3000`. |
| `FX_WEB_HOST` | no | Address the server listens on (IPv4, IPv6 or `localhost`). Default `127.0.0.1`. `--host` on the command line wins over it. |
| `FX_SESSIONS_DIR` | no | Where libfx keeps sessions. Default `<FX_HOME>/sessions`. |
| `FX_WORK_DIR` | no | The one folder the file tools may touch. Default `<FX_HOME>/bot/workspace`. |
| `FX_WEB_SKIP_BUILD` | no | Do not build the window on start; serve `web/dist` as it is. |

The first `npm run web` builds the window (about ten seconds) and serves it from
`web/dist`. `npm run build:web` rebuilds it by hand. `npm run web` needs no
manual build first.

`FX_HOME` holds everything the app writes: `sessions/` for libfx, and
`bot/bot.db` for the SQLite store (bots, groups, members, session index,
messages, tool calls, memories).

The app does not read `.env` by itself. Set the variables in your shell or run
`node --env-file=.env src/index.js`.

## Test

```sh
npm test
```

The tests call no model and use no package beyond Node. They cover `FX_HOME`
and `FX_WORK_DIR`, the SQLite store and its migration, the seed, admin rules,
reply order, the turn block, the ten tools and every path refusal, the web
routes and their JSON errors, the SSE stream, and the window's channel
(`test/dscompat.test.js`) on a temporary database with a stub reply.

## Tools

Every bot gets the same ten tools from `src/tools.js`:

| Tool | `idempotent` | What it does |
| --- | --- | --- |
| `post_to_group` | `false` | Write a short message into a group log. |
| `read_group_history` | `true` | Read the last messages of a group log. |
| `list_files` | `true` | List files under the workspace, depth 1 to 3, at most 200 entries. |
| `read_file` | `true` | Read one UTF-8 text file. Default 16 KiB, at most 64 KiB. |
| `write_file` | `false` | Create or change one file. `replace` by default, `append` on request. |
| `fetch_url` | `true` | GET one public http or https page; private hosts are refused. |
| `manage_bot` | `false` | `list`, `create` and `update` bots. |
| `manage_group` | `false` | `list`, `create`, `add_member`, `remove_member`, `set_admin`, `set_reply_mode`. |
| `remember` | `false` | Save one note, private or shared with the group. |
| `recall` | `true` | Read your own notes and the notes shared with your group. |

A refused call returns `{"ok":false,"error":"..."}` to the model and the turn
goes on. The file tools work only inside the workspace.

## Groups and reply modes

- A group has one admin bot and any number of members.
- `admin`: only the admin answers.
- `all`: every member answers, one after another. `chain` is another name for
  `all`.
- Type `@name` in the composer to call one bot; the mention wins over the mode.
- In every mode, each reply after the first sees a short block with what the
  earlier replies of the same turn said and called. Tool results never go in it.

## REPL commands

| Command | What it does |
| --- | --- |
| `:list` | Bots, groups, admins, reply modes, members, sessions. |
| `:post <group> <message>` | Send to the group; the mode picks the bots. |
| `:post <group> <bot> <message>` | Send straight to one bot's session. |
| `:history <group> <bot>` | The stored conversation and its tool calls. |
| `:memory <bot> [query]` | The bot's notes and the notes shared with its group. |
| `:newbot <name>` / `:newgroup <name>` | Create a bot or a group. A bot and a group may not share one name. |
| `:add`, `:remove`, `:mode`, `:admin` | Change a group. |
| `:rmbot <bot>` / `:rmgroup <group>` | Delete, after `yes`. A bot's own direct chat is deleted with the bot. |
| `:help`, `:quit` | Leave or list the commands. |
| `<text>` | Send the text to the last group and bot. |

## Notes from libfx

- libfx checks the model id in the streamed answer. A router that rewrites the
  id ends the turn with `ModelFailed`: set the bot's model to the id the router
  echoes back.
- libfx sends one extra model request after each turn, for the session title.
- A session model and session instructions work per turn; an edited bot takes
  effect on its next turn, with no restart.
- `FX_DEBUG=1` prints each request, event and raw tool call to stderr.

## Layout

```
src/home.js        FX_HOME and FX_SESSIONS_DIR
src/data.js        SQLite: bots, groups, members, sessions, messages, memories, tool calls
src/seed.js        the first-run team
src/team.js        the model and session options for one turn
src/reply.js       which bots answer, in what order
src/context.js     the turn block a bot gets at the top of its prompt
src/turn.js        one chain turn: one turn id, the bots in order
src/engine.js      one web turn: the bots in order, each reply yielded at once
src/tools.js       the ten tools every bot shares
src/workdir.js     FX_WORK_DIR and the path guard
src/net.js         the host guard and the capped GET
src/agents.js      one agent per bot, created once or on first use
src/web.js         the HTTP server, the JSON routes, the SSE stream, web/dist
src/webhost.js     the listen address: --host, then FX_WEB_HOST, then loopback
src/dscompat.js    the window's channel, on the store and the agents
src/index.js       the stdin REPL
public/            the plain page at /simple
web/               the vendored DS-Bot window and its build
test/              dependency-free checks with node:test
docs/              notes, including the window's screen-by-screen status
```
