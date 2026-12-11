# AramGPT (Discord)

An AI Discord bot running the [Melbow Engine](https://github.com/80HD-0/melbow), ported to Cloudflare Workers. Free to host, no server to babysit.

The upstream engine is a Node.js bot built on `discord.js` and the filesystem. This repo keeps the same engine behavior — mention-to-reply, personas, per-user memory, loading messages, fallback endpoints, and slash commands — but implements it on the existing Workers runtime:

- Discord gateway (WebSocket, heartbeats, resume, cron revival) stays in a Durable Object.
- Memory and per-user settings live in Durable Object SQLite instead of `memfiles/*.json` and `userconf/*.json`.
- AI calls use `fetch` instead of the OpenAI SDK.
- Commands are plain Discord JSON, so `/deploy` and the registration script share one source of truth.

## Features

- Chat by pinging the bot: `@AramGPT What's 1+1?`
- Per-user conversation memory that follows you across channels and servers
- `/clearmemory` — clears your memory and resets the default persona
- `/sysprompt` — switches to one of the owner-set personas
- `/userprompt` — appends a second system prompt on top of the persona
- `/discreet` — private ephemeral AI answer
- `/fastmodel` — toggles the faster model
- `/waitmsgs` — toggles the random "Response loading..." message
- `/authorize` / `/deauthorize` — let another user (not) join your memory file
- `/joinmem` — join an authorized user's conversation, or leave it blank to unjoin
- `/cancelrequest` — aborts your current in-flight AI request
- `/ping`, `/info`, `/help`
- Primary + fallback AI endpoint, with fast/fallback model support
- Stays online on its own (Durable Object keeps the gateway alive, a cron job revives it if Discord drops the connection)

## How to use

Ping the bot in a channel it can see:

```
@AramGPT What's 1+1?
```

AramGPT replies. That's it.

> Note: a freshly registered slash command can take up to **1 hour** to show up globally on Discord.

## Configuration

Non-secret settings live in [`melbow.config.json`](./melbow.config.json): personas, default persona, model names, endpoints, loading messages, and the mention toggles. With `respondToEveryone` and `respondToRoleMentions` enabled, the bot answers `@everyone`, `@here`, and pings of any role it holds — matching discord.js/Melbow, where `mentions.has(bot)` is true for those. Replies are sent with `allowed_mentions: { parse: [] }`, so the bot can never re-ping everyone, roles, or users.

Secrets live in Cloudflare, never in the repo:

```bash
npx wrangler secret put DISCORD_TOKEN
npx wrangler secret put MELBOW_AI_TOKEN          # or reuse GROQ_API_KEY
npx wrangler secret put MELBOW_AI_TOKEN_FALLBACK # optional, only with endpointFallback
```

`MELBOW_AI_TOKEN` falls back to `GROQ_API_KEY` if you prefer the old name.

## Development

```bash
npm install
npm run build          # syntax-check all source files
npm run dev            # http://localhost:8787
npm run deploy
```

Command registration reads the same registry as the Worker:

```bash
DISCORD_APP_ID=... DISCORD_TOKEN=... npm run register:commands
```

See [`.dev.vars.example`](./.dev.vars.example) for the local format.

## Updating the Melbow engine

The port is not a git submodule, so upstream updates are reviewed before they land. Updates are pinned to the release named by `engineVersion` in `melbow.config.json` (currently `1.2.1`).

```bash
npm run melbow:check             # is a newer release out?
npm run melbow:preview -- 1.2.1  # show what changed since the pin
npm run melbow:bump -- 1.2.1     # move the pin to 1.2.1
npm run melbow:update            # show drift between the pinned release and this port
```

`melbow:check` and `melbow:preview` are read-only. `melbow:bump` edits `engineVersion` but does not port the engine changes, so the bot keeps running the old behavior until you update `src/`.

The files changed by a release usually map like this:

| Upstream | Ported file |
|---|---|
| `bot.js` | `src/gateway.js` |
| `common.js` | `src/melbow/common.js` |
| `commands/utility/*.js` | `src/melbow/commands.js` |
| `updatecommands.js` | `scripts/register-commands.mjs` |
| `configexample.json` | `melbow.config.json` |

For a one-off look at another release without changing the pin:

```bash
MELBOW_VERSION=1.0 npm run melbow:update
```

Mel announces new melbow releases in Discord, so `npm run melbow:check` is only needed when you want to confirm the pin yourself.

Review the diffs, port the changes you want, run `npm run build`, and commit. Fetching or bumping a release alone does not change the running bot.


## Where is AramGPT?

The only public server that has AramGPT is [AramCZ's Basement](https://discord.gg/x8m4NjEaSs)

## Can I add AramGPT to my server?

Not the hosted public bot, sorry. But if you run a public server and want AramGPT, [contact me](mailto:aramcz@protonmail.com) — or host the bot yourself. It's free.

Made by [AramCZ](https://aramcz.is-a.dev)
