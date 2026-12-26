---
name: add-discord
description: Add Discord bot channel integration via Chat SDK.
---

# Add Discord Channel

Adds Discord bot support via the Chat SDK bridge. NanoClaw doesn't ship channels
in trunk — this skill copies the Discord adapter in from the `channels` branch.

The mechanical steps under **Apply** carry `nc:` directive fences: an agent
reads the prose and applies them, and a parser can apply them deterministically
from the same document. Every directive is idempotent, so the whole skill is
safe to re-run; anything a parser can't apply falls back to the prose beside it.

## Apply

### 1. Copy the adapter and its tests

Fetch the `channels` branch and copy the Discord adapter and its tests into
`src/channels/` (overwrite — the branch is canonical):

```nc:copy from-branch:channels
src/channels/discord.ts
src/channels/discord.test.ts
src/channels/discord-registration.test.ts
src/channels/discord-credential-check.test.ts
src/channels/discord-gateway.test.ts
```

Every install path copies from the first remote that carries `channels`,
origin first, so a fork that carries its own `channels` branch (for example,
adapter changes not yet upstream) on origin copies its own adapter. To pick
another remote, set `NANOCLAW_REGISTRY_REMOTE=<remote>` in `.env`.
`NANOCLAW_REGISTRY_REMOTE`, or the older `NANOCLAW_CHANNELS_REMOTE`, in the
process environment overrides `.env`. `/update-nanoclaw`'s refresh reads only
the environment, so when the remote you name is not the one origin first would
pick, export the same name in the login profile too. Otherwise remove an old
export once the setting is in `.env`. A named remote that does not exist or has
no `channels` branch stops the copy with an error, and so does a probe of a
remote that cannot be reached. A named remote is the only one probed.

### 2. Register the adapter

Append the self-registration import to the channel barrel (skipped if the line
is already present). This one line is the skill's only reach-in into core:

```nc:append to:src/channels/index.ts
import './discord.js';
```

### 3. Configure the adapter patch

Adapter 4.41.1 drops every server message that @mentions anyone. It serializes
the Discord gateway packet after discord.js has patched it in place into a
circular object, so the forward throws and the message never arrives. The
committed pnpm patch backports the fix from adapter 4.42.0. Register it before
installing the package. pnpm reapplies it after every install and fails if the
pinned package drifts away from the patch:

```nc:copy
patches/@chat-adapter__discord@4.41.1.patch
```

Re-runs only: the step below skips an adapter that is already installed, so this
`pnpm add` moves it to 4.41.1 with the patch. A fresh install gets the patch
from the step below (pnpm rejects a patch for a package that isn't installed
yet):

```nc:run effect:refresh
pnpm pkg set 'pnpm.patchedDependencies[@chat-adapter/discord@4.41.1]=patches/@chat-adapter__discord@4.41.1.patch'
if node -e 'const p = require("./package.json"); process.exit(p.dependencies?.["@chat-adapter/discord"] || p.devDependencies?.["@chat-adapter/discord"] ? 0 : 1)'; then pnpm add @chat-adapter/discord@4.41.1; fi
```

Adapter 4.42.0 and later carry the fix. Installs keep this registration, so the
bump past 4.41.1 must replace this step with an `effect:refresh` step that
removes it before the install, or refreshes fail with `ERR_PNPM_UNUSED_PATCH`.

### 4. Install the adapter package

Pinned to an exact version — the supply-chain policy rejects ranges and `latest`:

```nc:dep
@chat-adapter/discord@4.41.1
```

### 5. Build and validate

Build first: it guards the typed `createChatSdkBridge(...)` core call and proves
the dependency is installed. Then run the three tests.

```nc:run effect:build
pnpm run build
```
```nc:run effect:test
pnpm exec vitest run src/channels/discord-registration.test.ts src/channels/discord-credential-check.test.ts src/channels/discord-gateway.test.ts
```

`discord-registration.test.ts` imports the real channel barrel and asserts the
registry contains `discord`. It goes red if the import line is deleted or drifts,
if the barrel fails to evaluate, or if `@chat-adapter/discord` isn't installed
(the import throws) — so it also covers the dependency from step 4. End-to-end
delivery against a real server is verified manually once the service runs.

`discord-credential-check.test.ts` runs a bot's setup against a stubbed Discord
and a fake bridge. It goes red when a Discord that never answers, or an error
other than a refusal, keeps a bot from starting.

`discord-gateway.test.ts` feeds the installed adapter a server message that
@mentions the bot, with the in-place change discord.js makes to it, and asserts
the message reaches the webhook as sent. It goes red when the adapter lacks the
step 3 patch.

## Credentials

Discord app setup is human and interactive — no parser can click through the
Discord Developer Portal. The adapter is installed and registered, but it can't
receive a message until the bot exists, has Message Content Intent, and shares a
server with you. Tell the user:

```nc:operator
Create the Discord bot:
1. Go to https://discord.com/developers/applications → New Application. Name it (e.g. "NanoClaw Assistant").
2. Bot tab → Add Bot if needed → Reset Token, then copy the Bot Token (it's shown only once).
3. Bot tab → Privileged Gateway Intents → enable Message Content Intent.
4. OAuth2 → URL Generator → Scopes: bot; Bot Permissions: Send Messages, Read Message History, Add Reactions, Attach Files, Use Slash Commands.
5. Open the generated URL and invite the bot to a server you're also in (a personal server is fine) — the bot can only DM you once you share a server.
```

Paste the Bot Token (it's shown only once). You don't paste the Application ID or
the Public Key by hand — the bot's own application record carries both, so a
single call derives them from the token:

```nc:prompt bot_token secret validate:^[A-Za-z0-9._-]{50,}$
Paste the Bot Token — Bot tab. Click `Reset Token` if you need a new one.
```

Read the application's own record. `GET /oauth2/applications/@me` returns the
Application ID (`id`), the Public Key (`verify_key`), and your own account as the
app's owner (`owner.id`) — so the App ID, the Public Key, and your Discord user ID
all come from this one call instead of being copied by hand. A bad token fails
here, before the restart, rather than silently later:

```nc:run capture:application_id=.id,public_key=.verify_key,owner_handle=.owner.id effect:fetch
curl -sf https://discord.com/api/v10/oauth2/applications/@me -H "Authorization: Bot {{bot_token}}"
```

Store the token and the two derived credentials — the adapter reads them from
`.env` and fails to start without `DISCORD_PUBLIC_KEY` and `DISCORD_APPLICATION_ID`
(set-if-absent, so a value you've already filled in is never overwritten):

```nc:env-set
DISCORD_BOT_TOKEN={{bot_token}}
DISCORD_APPLICATION_ID={{application_id}}
DISCORD_PUBLIC_KEY={{public_key}}
```
## Restart

Restart the service so it loads the Discord adapter and the credentials you just
stored, and wait for its CLI socket before resolving:

```nc:run effect:restart
bash setup/lib/restart.sh
```

## Invite the bot to a shared server

The bot can only DM you once it shares a server with you. If you didn't already
invite it via the OAuth2 URL Generator while setting up the app, do it now: add
the bot to a server you're also in (a personal server is fine). Tell the user:

```nc:operator
Open the invite link — https://discord.com/oauth2/authorize?client_id={{application_id}}&scope=bot&permissions=2147584064 — and add the bot to a server you're also in (a personal server works fine); the bot can only DM you once you share a server. If you already invited it while setting up the app, you can skip this.
```

## Resolve your DM channel

The agent talks to you in your direct-message channel with the bot. Your Discord
user ID was already derived as the application's owner (`owner_handle`), so all
that's left is to open the DM and read back its channel id.

Open the DM with `POST /users/@me/channels` and take the channel id it returns as
the conversation address `discord:@me:<channelId>` (if Discord refuses, the bot
doesn't share a server with you yet — invite it, then retry):

```nc:run capture:platform_id effect:fetch
curl -s -X POST https://discord.com/api/v10/users/@me/channels -H "Authorization: Bot {{bot_token}}" -H "Content-Type: application/json" -d '{"recipient_id":"{{owner_handle}}"}' | jq -er '.id // error("no channel id") | "discord:@me:" + .'
```

`owner_handle` and `platform_id` are what the owner-wiring step needs. The
greeting goes out over the DM channel, which works as soon as the bot shares a
server with you.

## Next Steps

If you're in the middle of `/setup`, return to the setup flow now. Otherwise wire
this channel with `/init-first-agent` (or `/manage-channels`).

## One bot per agent group (optional)

By default one bot speaks for every agent, so in a room shared by several agents
every reply arrives under the same name. To give each agent group its own name
and picture, add a bot per agent. The bot set up above keeps the instance key
`discord`, its `.env` keys and the owner's DM with it. An approval card from a
session with no chat (a scheduled task), or from a room the agent has left,
comes through the agent's own bot once the agent is wired to exactly one bot.
Otherwise a card from a room comes through that room's bot, and a card with no
room through the bot of the approver's cached DM (the bot above, unless a later
card moved it). Gateway cards (credentialed requests held for approval) come
through the cached DM's bot even from a room. Each further bot registers as
`discord-<name>`, where `<name>` is a short lowercase label (letters, digits,
dashes). Name it by role, for example `architect`, so the key outlives any
renaming of the agent.

For each further bot, in the Developer Portal:

1. New Application. The application's **Name** is the bot's display name, its
   **App Icon** is the bot's picture, and its **Description** is the bot's About
   Me (190 characters at most).
2. Bot tab → Reset Token and copy it (shown once); Privileged Gateway Intents →
   enable Message Content Intent.
3. Invite it with
   `https://discord.com/oauth2/authorize?client_id=<application id>&scope=bot&permissions=311385230400`
   to the same server, and add it to every channel its agent works in. The
   permissions are the ones above plus View Channel, Create Public Threads and
   Send Messages in Threads, since group replies go into threads.

Derive the application id and public key from the token, exactly as above:
`curl -sf https://discord.com/api/v10/oauth2/applications/@me -H "Authorization: Bot <token>"`
gives `id` and `verify_key`. Then add the bot to `.env`, its name uppercased and
dashes turned to underscores:

```bash
DISCORD_INSTANCES=architect,code-reviewer
DISCORD_BOT_TOKEN_ARCHITECT=<token>
DISCORD_APPLICATION_ID_ARCHITECT=<id>
DISCORD_PUBLIC_KEY_ARCHITECT=<verify_key>
```

Restart (`bash setup/lib/restart.sh`). Each bot starts on its own: a bot missing a
value is skipped with `Discord bot credentials incomplete, skipping` naming its
instance, and a value Discord rejects logs `Failed to start channel adapter` for
that instance only; the other bots run either way. A bot that gets no answer from
Discord within 5 seconds starts unchecked, with a warning naming it. `setup/verify.ts` reports each
named bot as `configured` or `incomplete`.

A room is reached through a bot by its own messaging-group row on that bot's
instance, wired to that bot's agent. Rows, wirings and destinations do not move by
themselves. Move one agent in one room at a time, a throwaway channel first, in
this order:

1. Answer any approval card still open for the room. An approved card replays its
   message into the row it was raised on.
2. Unwire the agent from the old row, and remove its destination for that row.
   Agent-initiated sends and scheduled tasks go out through the agent's oldest
   destination for a room, so a destination left behind keeps them on the old bot.
   `ncl wirings list` and `ncl destinations list` give the ids and the local name.

   ```bash
   ncl wirings delete --id <wiring id>
   ncl destinations remove --agent-group-id <agent group id> --local-name <local name>
   ```

3. Create the row on the new instance, as a group, named with the local name you
   just freed, and wire the agent to it. The wiring names the agent's new
   destination after the row, so prompts and tasks that name the room still reach
   it.

   ```bash
   ncl messaging-groups create --channel-type discord --platform-id discord:<guildId>:<channelId> --instance discord-architect --is-group 1 --name <local name>
   ncl wirings create --channel-type discord --platform-id discord:<guildId>:<channelId> --instance discord-architect --agent-group <folder>
   ```

4. Check that a message gets one reply, under the new bot's name, and that one of
   the agent's scheduled tasks posts under it too.

Leave the old row in place; it keeps the room's past sessions. In a room shared by
several agents, the agent that stays on the default bot keeps its wiring on the
default row and every other agent moves as above. If no agent is left on the
default row, remove the default bot from the channel, or a mention of it asks the
owner to register the room again. To move an agent back, run the same steps the
other way: unwire it from the new row and remove that destination, then wire it to
the old row again. The new row is then unwired, so a mention of the named bot in
that room asks the owner to register the room again. That card is expected, not a
fault; remove the named bot from the channel to stop it.

The first time a new sender writes in a room on a named bot, the approval card
arrives in the owner's DM with that bot. Posts by bots, the other agents' bots
among them, are dropped before they reach any agent.

## Channel Info

- **type**: `discord`
- **terminology**: Discord has "servers" (also called "guilds") containing "channels." Text channels start with #. The bot can also receive direct messages.
- **platform-id-format**: `discord:@me:{dmChannelId}` for the owner DM (e.g. `discord:@me:1399...`), `discord:{guildId}:{channelId}` for server channels — both IDs required for channels.
- **how-to-find-id**: Enable Developer Mode in Discord (Settings > App Settings > Advanced > Developer Mode). Then right-click a server and select "Copy Server ID" for the guild ID, and right-click the text channel and select "Copy Channel ID." The platform ID format used in registration is `discord:{guildId}:{channelId}` — both IDs are required.
- **supports-threads**: yes
- **typical-use**: Interactive chat — server channels or direct messages
- **default-isolation**: Same agent group for your personal server. Separate agent group for servers with different communities or where different members have different information boundaries.

## Troubleshooting

**The Bot Token paste is rejected.** The token must be at least 50 characters of letters, digits, dots, underscores, and hyphens — a real Bot Token has two `.` separators. It lives under **Bot → Reset Token** in the Developer Portal and is shown only once; reset to get a fresh one. The short numeric **Application ID** and the **OAuth2 Client Secret** are different values and won't pass.

**`applications/@me` returns 401.** The token was reset since you copied it, or a stray space/newline came along with the paste. Reset the token in the Bot tab and re-run the check — it fails here on purpose, before the restart, while the credential is still cheap to fix.

**The bot is online but never sees your messages.** Two usual causes: Message Content Intent is off (Bot tab → Privileged Gateway Intents), so message bodies arrive empty and nothing triggers; or the bot doesn't share a server with you — in which case `POST /users/@me/channels` also refuses. Open the invite URL and add the bot to a server you're in, then retry.

**`pnpm add`, `install` or `remove` fails with `ERR_PNPM_UNUSED_PATCH` for `@chat-adapter/discord@4.41.1`.** The adapter was moved off 4.41.1, the version the patch is for. Move it back with `pnpm add @chat-adapter/discord@4.41.1`, or re-run `/add-discord`. Don't drop the patch to keep a newer adapter: it needs a newer `chat` than the 4.41.1 that core pins, so the build fails with `TS2322`. To remove Discord, follow `REMOVE.md`, which deletes the patch registration first.

**Adapter looks installed but Discord never connects.** Run `pnpm exec vitest run src/channels/discord-registration.test.ts` — red means the barrel import or the `@chat-adapter/discord` install drifted, so re-run the Apply steps. If it's green, the service probably hasn't restarted since the credentials were stored: `bash setup/lib/restart.sh`, then check `logs/nanoclaw.error.log` for missing `DISCORD_PUBLIC_KEY` / `DISCORD_APPLICATION_ID` complaints.
