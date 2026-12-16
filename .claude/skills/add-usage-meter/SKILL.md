---
name: add-usage-meter
description: Let chosen agents read the owner's weekly Claude plan usage (seven-day percent used and its reset time) from a file, written by a status line command in the owner's own interactive Claude Code session on the host, with no login, call or timer of its own. Use when an agent that plans work against the usage limit (a Project Manager, an Architect) should read the meter without the owner sending screenshots.
---

# Add usage meter

Claude Code hands its status line command a JSON payload on every update of an interactive
session. Once the session has sent a prompt, the payload carries `rate_limits`: the plan's
`seven_day` window (and `five_hour` on plans that have one), each with `used_percentage` and
`resets_at`. This skill's script reads that payload from stdin, writes a few named fields to a
file in a folder the agents mount read-only, and prints a short status line.

Nothing in an agent calls out for the numbers and no agent holds the owner's login: the only
writer is the owner's own session. The file is only as fresh as that session's last update, so a
reader must treat an old file as unknown.

- **The file,** `<out dir>/usage.json`, JSON with these fields only:
  - `status`: `ok`, or `unavailable` when the payload has no current seven-day window (before a
    session's first prompt, an expired login is assumed to look the same, or its reset time has
    passed) or a window is not in the shape above (finite numbers, a reset time a date can hold).
    An unavailable reading carries no number, even if the last one was good.
  - `read_at`: when the script ran, from its own clock, never from the payload or a model.
  - `numbers_as_of` (ok only): when the numbers were read; the same as `read_at` on this route.
  - `unavailable_since` (unavailable only): when this run found no numbers.
  - `seven_day` (ok only): `{ "used_percent": <number>, "resets_at": "<ISO time>" }`.
  - `five_hour` (ok only): the same shape, or `"absent"` when the payload has no such window, sets
    it to null, or its reset time has passed. A missing window is never written as zero.
  - `fable_used_percent`: always `"unavailable"`; the status line payload has no per-model row.
  - `claude_code_version`: the payload's `version`, or `unknown`.
- **The write:** a temp file with a unique name in the same folder, renamed into place, so a
  reader never sees half a file, even with two sessions writing at once. A failed write removes
  its temp file.
- **The status line:** `usage: 7d 21%`, or `usage: unavailable`, with ` (not written)` when the
  write failed. The command exits 0 whatever the write does.
- **Freshness:** a status line runs only when the session does something (start, a prompt, a
  reply). Leave `refreshInterval` unset: a rerun on a timer would move `read_at` while the numbers
  stay where they were.

Claude Code hands `rate_limits` from version 2.1.80 on; 2.1.335 is the version this was built and
checked against. Nothing pins the version.

The script runs from the built host (`dist/`), so the install's build must include it. Nothing in
the running host process changes, so applying this needs no service restart.

## Steps

Run steps 1 and 2 from the NanoClaw project root, as the account that runs NanoClaw. Each step is
safe to re-run.

### 1. Copy the script and tests, test and build

```bash
mkdir -p src/usage-meter
cp -p .claude/skills/add-usage-meter/resources/*.ts src/usage-meter/
pnpm exec vitest run src/usage-meter
pnpm run build
```

- `meter.test.ts` runs the script on hand-built payloads: both windows (extra payload fields must
  not reach the file), the seven-day window alone, no `rate_limits`, a seven-day or five-hour
  reset in the past, unrecognized replies (not JSON, a percent past its range, a string reset
  time, a reset past what a date can hold, a window with no reset time), two writes in a row, and
  a failed write.
- `skill-sync.test.ts` fails if a file in `src/usage-meter/` and its copy in `resources/` differ.
  `resources/` is the canonical copy.

### 2. Make the folder and mount it

Use a folder under a root that is already on the mount allowlist for the reading agents, for
example the Project Manager's exports folder; a mount whose host folder is missing is dropped at
spawn, so make it first:

```bash
mkdir -p <exports path>/usage-meter
```

An agent that already mounts the exports root sees it there. For any other agent, add one
read-only row for this folder only and restart the agent (operator-only):

```bash
ncl groups config add-mount --id <group-id> --host <exports path>/usage-meter --container usage-meter --ro
ncl groups restart --id <group-id>
```

### 3. Point the owner's status line at it

In the settings of the Claude Code that the owner runs interactively (`~/.claude/settings.json`,
or the source it is generated from, if something generates it), set the status line to run the
script with absolute paths: the command runs from whatever folder the session is in. This replaces
any status line already set: write down its command first, so removing this skill can put it back.

On Linux or macOS, on the same machine as the install:

```json
"statusLine": {
  "type": "command",
  "command": "node /home/<user>/nanoclaw/dist/usage-meter/main.js /home/<user>/exports/usage-meter"
}
```

On Windows, with NanoClaw in a WSL distro, call into the distro with `wsl.exe`:

```json
"statusLine": {
  "type": "command",
  "command": "wsl.exe -d <distro> -u <user> -e node //home/<user>/nanoclaw/dist/usage-meter/main.js //home/<user>/exports/usage-meter"
}
```

The doubled leading slash keeps Git Bash, which Claude Code on Windows may use to run the command,
from rewriting the path as a Windows one; Linux reads `//home` as `/home`. `-e` runs `node` with
no shell, so `node` must be on the distro's default `PATH` (`/usr/bin/node`, not a version
manager's shim). Each update starts `wsl.exe` once.

Do not set `refreshInterval`.

### 4. Check

Start a session and send one prompt. Then, on the host:

```bash
cat <exports path>/usage-meter/usage.json
```

`status` is `ok`, `read_at` is this minute, and `seven_day.used_percent` matches `/usage`. The
status line shows `usage: 7d <n>%`. A fresh session before its first prompt shows
`usage: unavailable` and writes `status: "unavailable"`.

Then check the reading side: ask each reading agent to read the file where it mounts it
(`/workspace/extra/exports/usage-meter/usage.json` through the exports root, or
`/workspace/extra/usage-meter/usage.json` for a row added in step 2) and say its `read_at`. An
agent that finds no file has no mount: look in the host log for `Additional mount REJECTED` with
`usage-meter` in it, which names the reason.

Optionally, tell the agents that read it, for example in their memory:

> The owner's weekly usage is `usage-meter/usage.json`. It is unknown when `read_at` is older than
> 6 hours, when `status` is `unavailable`, when the file is missing or does not parse, or when the
> window you need is `absent`. Fable's own number is never in this file.

## Troubleshooting

- **The status line shows nothing:** run the command by hand with `echo '{}' |` in front of it. On
  Windows, `wsl.exe -l -v` shows whether the distro exists and runs.
- **`(not written)`:** the folder is missing or not writable by `<user>`. Make it (step 2).
- **Always `unavailable`:** the session has not sent a prompt yet, the login may have expired, or
  the payload's `rate_limits` changed shape. Log the payload's key names (never its values) to see.
- **`skill-sync.test.ts` fails:** make the same edit on both sides; `resources/` is the canonical
  copy.
