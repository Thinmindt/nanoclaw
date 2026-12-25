---
name: add-codex
description: Use Codex (OpenAI's codex app-server) as a full agent provider — planning, tool orchestration, MCP tools, server-side history, session resume — alongside or instead of Claude. ChatGPT subscription or OpenAI API key, vault-only via the selected gateway. Per-group via `ncl groups config update --provider codex`. Distinct from using OpenAI as an MCP tool (where Claude remains the planner).
metadata:
  nanoclaw-provider: codex
  nanoclaw-provider-label: Codex
  nanoclaw-provider-hint: OpenAI — ChatGPT subscription or API key
  nanoclaw-provider-offered: 'true'
  nanoclaw-provider-image: local-required
---

# Codex agent provider

> Shortcut: `pnpm exec tsx setup/index.ts --step provider-auth codex` performs this whole install (manifest-driven from this skill's payload: files, barrels, CLI manifest entry, image rebuild, host rebuild and restart) plus auth in one command. The steps below are the same operations, for agent-driven or manual application.

NanoClaw selects each group's agent backend from `container_configs.provider` (default `claude`). This skill installs the Codex provider: copy this skill's payload, append one import to each of the three provider barrels, add the pinned Codex CLI to the container manifest (`container/cli-tools.json`), rebuild, then run the vault auth walk-through.

The provider runs `codex app-server` as a child process speaking JSON-RPC over stdio: native streaming, MCP tools, server-side conversation history (the continuation is a thread id, no on-disk transcript). Credentials are **vault-only**: The selected gateway serves a sentinel `auth.json` stub into the container and swaps the real ChatGPT token or API key on the wire — no key in `.env`, nothing readable in the container.

The mechanical steps under **Install** carry `nc:` directive fences: an agent reads the prose and applies them, and a parser can apply them deterministically from the same document. Every directive is idempotent, so the whole skill is safe to re-run; anything a parser can't apply falls back to the prose beside it.

## Install

### Pre-flight

Requires `src/project-doc-compose.ts` and core's shared exchange archive
(`container/agent-runner/src/provider-contracts/exchange-archive.ts`) on trunk.
If either is missing, stop and tell the operator to run `/update-nanoclaw` first.

Check whether the payload is already wired (a prior apply, or a trunk that still carries it). All of these present means installed — skip to **Authenticate**:

- `src/providers/codex.ts` and `src/providers/codex-agents-md.ts`
- `container/agent-runner/src/providers/codex.ts` and `codex-app-server.ts`
- `setup/providers/codex.ts` and both `provider-contracts/codex.ts` declarations (host and container)
- `import './codex.js';` in the three provider barrels and both contract barrels
- an `@openai/codex` entry in `container/cli-tools.json`
- the `/etc/codex/hooks.json` and `/etc/codex/requirements.toml` lines in `container/Dockerfile`

### 1. Copy the payload

Copy the Codex payload from this skill's `payload/` into all three trees (additive — overwrite each file). The host files are the provider contribution + the AGENTS.md size cap (composition itself lives in trunk's `src/project-doc-compose.ts`, driven by the codex host contract) + their guards; the container files are the provider runtime (turn loop, JSON-RPC wrapper, native memory SessionStart hook) + their guards, and the runtime contract archives each exchange through core's shared archive; the setup files are the picker entry + vault auth walk-through + their guards; `container/AGENTS.md` is the runtime-contract base the composed AGENTS.md embeds.

The host contract (`src/provider-contracts/codex.ts`) and the setup entry carry the authentication hook for the selected gateway: the same login choices, with custody delegated to the gateway. The setup screens and step sequence do not change.

```nc:copy
payload/src/providers/codex.ts -> src/providers/codex.ts
payload/src/providers/codex-agents-md.ts -> src/providers/codex-agents-md.ts
payload/src/providers/codex-registration.test.ts -> src/providers/codex-registration.test.ts
payload/src/providers/codex-host-contribution.test.ts -> src/providers/codex-host-contribution.test.ts
payload/src/providers/codex-agents-md.test.ts -> src/providers/codex-agents-md.test.ts
payload/container/agent-runner/src/providers/codex.ts -> container/agent-runner/src/providers/codex.ts
payload/container/agent-runner/src/providers/codex-app-server.ts -> container/agent-runner/src/providers/codex-app-server.ts
payload/container/agent-runner/src/providers/codex-registration.test.ts -> container/agent-runner/src/providers/codex-registration.test.ts
payload/container/agent-runner/src/providers/codex.factory.test.ts -> container/agent-runner/src/providers/codex.factory.test.ts
payload/container/agent-runner/src/providers/codex.turns.test.ts -> container/agent-runner/src/providers/codex.turns.test.ts
payload/container/agent-runner/src/providers/codex.midturn-delivery.test.ts -> container/agent-runner/src/providers/codex.midturn-delivery.test.ts
payload/container/agent-runner/src/providers/codex-app-server.test.ts -> container/agent-runner/src/providers/codex-app-server.test.ts
payload/container/agent-runner/src/providers/codex-contract-parity.test.ts -> container/agent-runner/src/providers/codex-contract-parity.test.ts
payload/container/agent-runner/src/providers/codex.conformance.test.ts -> container/agent-runner/src/providers/codex.conformance.test.ts
payload/container/agent-runner/src/providers/codex-cli-tools.test.ts -> container/agent-runner/src/providers/codex-cli-tools.test.ts
payload/container/agent-runner/src/providers/codex-app-server.contract.test.ts -> container/agent-runner/src/providers/codex-app-server.contract.test.ts
payload/container/agent-runner/src/providers/codex-app-server-schema/0.179.0/ClientRequest.json -> container/agent-runner/src/providers/codex-app-server-schema/0.179.0/ClientRequest.json
payload/container/agent-runner/src/provider-contracts/codex.ts -> container/agent-runner/src/provider-contracts/codex.ts
payload/setup/providers/codex-registration.test.ts -> setup/providers/codex-registration.test.ts
payload/container/AGENTS.md -> container/AGENTS.md
payload/src/provider-contracts/codex.ts -> src/provider-contracts/codex.ts
payload/setup/providers/codex.ts -> setup/providers/codex.ts
payload/setup/providers/codex.test.ts -> setup/providers/codex.test.ts
payload/scripts/codex-auth.ts -> scripts/codex-auth.ts
```

`scripts/codex-auth.ts` is the host entry for signing in again after a ChatGPT login expires or is
revoked; see **Recover a ChatGPT login**.

The payload used to ship its own copy of the exchange archive. Once neither Codex
file imports it, this step removes it, so a refreshed install ends up with the same
files as a fresh one. An install that kept older Codex files keeps the copy they need.

```nc:run effect:refresh
grep -qsF ./exchange-archive.js container/agent-runner/src/providers/codex.ts || grep -qsF providers/exchange-archive.js container/agent-runner/src/provider-contracts/codex.ts || rm -f container/agent-runner/src/providers/exchange-archive.ts container/agent-runner/src/providers/exchange-archive.test.ts
```

The app-server schema folder is named for the pinned Codex version and moves with the pin (step 3).
A refresh removes any other version's folder, so one schema is left.

```nc:run effect:refresh
for d in container/agent-runner/src/providers/codex-app-server-schema/*/; do [ "$d" = container/agent-runner/src/providers/codex-app-server-schema/0.179.0/ ] || rm -rf "$d"; done
```

### Managed hook and requirements files

This fork's runtime runs Codex without `--dangerously-bypass-hook-trust`, so it runs only managed
hooks. The one managed hook is the memory
hook in `codex-hooks.json`, which the image installs root-owned at `/etc/codex/hooks.json` (step 3).
A hook the agent writes in its Codex home or its workspace stays untrusted and never runs.
Web search is off the same way: `codex-requirements.toml`, installed root-owned at
`/etc/codex/requirements.toml`, allows only the `disabled` mode, so Codex refuses any mode the
agent's own `config.toml` asks for. Web search runs on OpenAI's side, where the egress gateway
never sees the query. The same file pins off the fourteen feature switches the runner writes off
(apps, plugins, remote plugins, the three browser-use switches, computer use, native memory,
Codex's self-update, and five more from the review of 0.179.0, each with its reason there),
so a config file the agent writes cannot turn one back on; for a project config file the smoke
test shows Codex holding the switch off, with no warning. A unit test fails when the pin and the runner's
values differ, and a change to the pin takes an image rebuild. `codex-requirements.control.toml`
is the smoke test's control: the same file with no switch pinned.

```nc:copy
payload/container/agent-runner/src/providers/codex-hooks.json -> container/agent-runner/src/providers/codex-hooks.json
payload/container/agent-runner/src/providers/codex-requirements.toml -> container/agent-runner/src/providers/codex-requirements.toml
payload/container/agent-runner/src/providers/codex-requirements.control.toml -> container/agent-runner/src/providers/codex-requirements.control.toml
payload/container/agent-runner/src/providers/codex-app-server.smoke.test.ts -> container/agent-runner/src/providers/codex-app-server.smoke.test.ts
payload/.github/workflows/codex-smoke.yml -> .github/workflows/codex-smoke.yml
```

### Switch allow list

Every feature switch Codex reports is either pinned off in `codex-requirements.toml` or listed with a reason in `codex-switch-allow-list.toml`: `codex-switches.test.ts` checks the two lists, and the smoke test fails on a switch Codex reports that is on neither, or a listed one it no longer reports.

```nc:copy
payload/container/agent-runner/src/providers/codex-switch-allow-list.toml -> container/agent-runner/src/providers/codex-switch-allow-list.toml
payload/container/agent-runner/src/providers/codex-switches.ts -> container/agent-runner/src/providers/codex-switches.ts
payload/container/agent-runner/src/providers/codex-switches.test.ts -> container/agent-runner/src/providers/codex-switches.test.ts
```

### 2. Wire the barrels

Append the self-registration import to each provider and contract barrel (skipped if already present).

```nc:append to:src/providers/index.ts
import './codex.js';
```

```nc:append to:src/provider-contracts/index.ts
import './codex.js';
```

```nc:append to:container/agent-runner/src/provider-contracts/index.ts
import './codex.js';
```

```nc:append to:container/agent-runner/src/providers/index.ts
import './codex.js';
```

```nc:append to:setup/providers/index.ts
import './codex.js';
```

### 3. CLI manifest

The agent's global Node CLIs install from `container/cli-tools.json` (a json-merge seam), not hand-edited Dockerfile layers. Add Codex by appending one entry — idempotent on `name`, so a re-run is a no-op. `@openai/codex` has no native postinstall, so no `onlyBuilt`. The Dockerfile already installs every manifest entry via pinned `pnpm install -g`; no Dockerfile edit is needed.

```nc:json-merge into:container/cli-tools.json key:name
{ "name": "@openai/codex", "version": "0.179.0" }
```

The version (`0.179.0`) is the canonical pin — this SKILL.md is the source of truth.
Moving it also moves the schema folder in step 1's `nc:copy` and refresh lines: regenerate the
schema from the new image, as `codex-app-server.contract.test.ts` says.
This fork pins above upstream on purpose (0.179.0 against upstream's 0.177.1): on an upstream pull,
keep the higher pin. A lower pin is a Codex downgrade onto Codex homes a newer version has written,
so copy each Codex group's `.codex-shared` folder before it.
Codex 0.156.0 and later look up the login's workspace id before any model request, so a ChatGPT login needs the credential gateway skill from the same NanoClaw release, which puts that id in the agent's stand-in login. `/update-nanoclaw` refreshes both together; do not refresh this skill alone on an older gateway.

The memory hook goes into the image as a managed hook, and the requirements file beside it. `/etc/codex` is root-owned, so the agent cannot change either.

```nc:append to:container/Dockerfile
# add-codex: Codex runs only managed hooks, and /etc/codex is root-owned.
COPY agent-runner/src/providers/codex-hooks.json /etc/codex/hooks.json
```

```nc:append to:container/Dockerfile
COPY agent-runner/src/providers/codex-requirements.toml /etc/codex/requirements.toml
```

### 4. Build

```nc:run effect:build
pnpm run build
pnpm exec tsc -p container/agent-runner/tsconfig.json --noEmit
./container/build.sh
```

### 5. Validate

```nc:run effect:test
pnpm exec tsx scripts/provider-contract-verifier.ts --required-declared codex
```

The registration tests import only the real barrels — they go red if a barrel line is missing, a barrel fails to evaluate, or the payload is broken.

None of those start the Codex binary. `codex-app-server.smoke.test.ts` does, in the built image and offline: it starts a thread on the pinned app-server and checks that only the image's hook runs, that it runs again after a compaction (against a localhost stub model, since Codex's own provider compacts remotely), that the binary reads apps, plugins, browser and computer use and memory as off, and that a web search mode the agent asks for is refused. It checks the restart path: a thread id a fresh Codex home does not have is treated as stale and a new thread starts, while the home that ran the thread resumes it. Then it starts a new conversation with a project config file in the working folder that turns every pinned switch on, and one with apps turned on in the repository folder above, and checks that Codex's feature list reads each switch off and, in the first, that no call reaches the apps server. `.github/workflows/codex-smoke.yml` runs it when the pin, the Dockerfile, the runtime, its schema folder or the workflow itself changes, twice: on the image as built, and with `codex-requirements.control.toml` mounted over the pin (`CODEX_SMOKE_CONTROL=1`), where each planted switch must read on. Its last two steps are the commands to run it locally.

## Authenticate

```nc:run effect:external
pnpm exec tsx setup/index.ts --step provider-auth codex
```

The same walk-through fresh installs get from the setup picker: ChatGPT subscription (browser login or device pairing) or an OpenAI API key, landed in the selected gateway’s vault. Idempotent — it short-circuits when a matching secret already exists, so it never replaces an expired login; use **Recover a ChatGPT login** for that. It finishes with the install check.

**With OneCLI: one vault, one ChatGPT account.** With logins for two accounts, OneCLI's stand-in login keeps its placeholder account id, which Codex won't accept, and the host log says to keep one login ([how to fix it](../../../docs/onecli-upgrades.md#certificate-and-credential-stub-files)). Two logins of the same account are fine for the account id, but two entries named `Codex` stop a re-login (next section).

## Recover a ChatGPT login

Token refresh belongs to the credential gateway; its skill says whether a login
needs signing in again after expiry. With OneCLI 1.42.0 it does, about ten days
after each sign-in (`.claude/skills/add-onecli/references/chatgpt-oauth-refresh.md`).
The container holds only a stand-in; never copy a live login into a group.

When Codex requests fail because the login expired or was revoked, run on the host:

```bash
pnpm exec tsx scripts/codex-auth.ts --reauth
# No browser on the host (shows a URL and a code instead):
pnpm exec tsx scripts/codex-auth.ts --reauth --method device
```

This runs `codex login` the way the first sign-in does (below), reads the login
file into memory before its folder is removed, and replaces the value of the stored `Codex` login through the
gateway's provider credential connection. The entry keeps its id, so every
agent granted it keeps its grant. The host writes the workspace id into an
agent's login stand-in when its container spawns, so a changed workspace
reaches an agent at its next container spawn. Retry the failed request.

It only replaces: with no stored ChatGPT login, or a gateway without provider
credential connections, it stops and points to the setup step above, which
signs in for the first time. A duplicate `Codex` entry or one with unexpected
metadata also stops it; the message names the fields to check in the gateway.

The ChatGPT sign-in, first or again, needs no Codex CLI on the host: it uses the host's `codex` when one runs, and otherwise runs the exact version pinned in `container/cli-tools.json` through `pnpm dlx`, from pnpm's cache, with no global install. Each sign-in runs under a private Codex home in `data/codex-login/`, removed when it ends, on Ctrl-C, a hangup or SIGTERM too; the user's own `~/.codex` is never used. If part of a stopped sign-in can't be seen to end, its folder stays and the command says where. A sign-in killed outright (`kill -9`, the OOM killer, a power loss) leaves its folder, maybe with a token, and prints nothing. Either way a sign-in an hour or more later removes the folder once no Codex process uses it; to clear it sooner, delete `data/codex-login/login-*` once no sign-in is running.

## Use it

After applying the steps above by hand on a running NanoClaw host, restart it first so it loads the Codex registration: `bash setup/lib/restart.sh`. The provider-auth shortcut already did this. A host still on the old build doesn't know Codex, and Codex groups fail on their first message.

Then, per group:

```bash
ncl groups config update --id <group-id> --provider codex
ncl groups restart --id <group-id>
```

Switching is an operator action — run it from the host. Every provider uses the
same `memory/` tree, so memory carries across automatically. Run
`/migrate-memory` only when upgrading a group that still has legacy `.seed.md`,
`CLAUDE.local.md`, or unindexed imported memory. See
[docs/provider-migration.md](../../docs/provider-migration.md).

### Default new groups to codex (optional)

New groups are created on the **instance default** (`DEFAULT_AGENT_PROVIDER` in `.env`, or `claude` when unset). Installing this skill wires codex in but does NOT change that default — "installed" is not "authenticated", so the default stays claude until you opt in explicitly.

After install, ask the operator before flipping it:

> "Codex is installed. Default new agent groups to codex? Existing groups keep their current provider."

On yes — set it, then restart the host so it takes effect:

```bash
pnpm exec tsx setup/index.ts --step set-env -- --key DEFAULT_AGENT_PROVIDER --value codex
launchctl kickstart -k gui/$(id -u)/com.nanoclaw   # macOS; Linux: systemctl --user restart nanoclaw
```

This affects only groups created afterward. Per-group `ncl groups config update --provider` still overrides the default in either direction. Creation itself stays provider-agnostic (no `--provider` flag — provider is a DB property stamped from the instance default at creation).

## Troubleshooting

- **Container dies at boot, channel silent:** `grep 'Container exited non-zero' logs/nanoclaw.error.log` — the `stderrTail` carries the reason (e.g. `Unknown provider: codex. Registered: claude` means the barrels aren't wired in the running build).
- **In-channel `Error: spawn codex ENOENT` on every message:** the image predates the manifest entry — re-run `./container/build.sh`.
- **Auth errors mid-conversation:** a stale ChatGPT login is replaced with `pnpm exec tsx scripts/codex-auth.ts --reauth` (**Recover a ChatGPT login**); a missing one is created with `pnpm exec tsx setup/index.ts --step provider-auth codex`.
