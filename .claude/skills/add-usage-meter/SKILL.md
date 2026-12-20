---
name: add-usage-meter
description: Let chosen agents read the owner's weekly Claude plan usage (seven-day percent used, its reset time, and Fable's own weekly percent) from a file, written either by a status line command in the owner's own interactive Claude Code session on the host or, on Windows with WSL, by an hourly task that runs Claude Code's own `/usage` under the owner's login. Use when an agent that plans work against the usage limit (a Project Manager, an Architect) should read the meter without the owner sending screenshots.
---

# Add usage meter

Two writers can fill the file; set up one of them.

- **The status line** (step 3). Claude Code hands its status line command a JSON payload on every
  update of an interactive session. Once the session has sent a prompt, the payload carries
  `rate_limits`: the plan's `seven_day` window (and `five_hour` on plans that have one), each with
  `used_percentage` and `resets_at`, and no per-model row. The file is only as fresh as that
  session's last update.
- **The hourly task** (step 4; Windows with NanoClaw in a WSL distro, the only system this route is
  written and tried for). A Windows scheduled task runs
  `claude -p "/usage" --output-format stream-json --verbose --no-session-persistence` under the
  owner's login every hour while the owner is logged on, and pipes the reply straight into the
  meter in WSL. The reply's `usage_report` carries the plan's rows, Fable's weekly row among them.
  `/usage` is a local command: on Claude Code 2.1.353 the reply counted no turns, cost or tokens,
  and `--no-session-persistence` keeps it from leaving a transcript that would hold the reply.

Both write the same file and the last rename wins, so run one. While moving from the status line
to the task, both write for a while, and the status line's readings carry no Fable number.

Nothing in an agent calls out for the numbers and no agent holds the owner's login. A reader must
treat an old file as unknown.

- **The file,** `<out dir>/usage.json`, JSON with these fields only:
  - `status`: `ok`, or `unavailable` when there is no current seven-day window or the numbers it
    needs are not in their documented shape. For the status line: no `rate_limits` before a
    session's first prompt (an expired login is assumed to look the same), a reset time that has
    passed, or a window without finite numbers. For the task: a reply with no `usage_report` or no
    all-models weekly row (a reply it does not recognize, Claude Code's own error text, an empty
    reply); an all-models or session row whose percent is not a number or whose reset is not a
    date; an all-models reset that has passed or is more than 7 days out; a session reset more than
    5 hours out; or a reply of any shape the reader does not expect. An unavailable reading carries
    no number, even if the last one was good.
  - `read_at`: when the script ran, from its own clock in the distro, never from the payload, the
    reply or a model.
  - `numbers_as_of` (ok only): when the numbers were read; the same as `read_at` on both routes.
  - `unavailable_since` (unavailable only): when the numbers went missing. A run that replaces an
    unavailable file keeps that file's time; over an ok file, a missing one or one that does not
    parse, it is this run's.
  - `seven_day` (ok only): `{ "used_percent": <number>, "resets_at": "<ISO time>" }`.
  - `five_hour` (ok only): the same shape, or `"absent"` when there is no such window, the status
    line payload sets it to null, the task's session row has a null reset, or its reset time has
    passed. A missing window is never written as zero.
  - `fable_used_percent`: Fable's weekly percent on an ok reading from the task, with
    `fable_resets_at` (an ISO time) beside it; otherwise `"unavailable"`: always from the status
    line, and from the task when the reply has no Fable weekly row, or that row's percent is not a
    number, or its reset is not a date, has passed or is more than 7 days out.
  - `claude_code_version`: the status line payload's `version`, or the version in the reply's init
    event, or `unknown`.
- **The write:** a temp file with a unique name in the same folder, renamed into place, so a
  reader never sees half a file, even with two writers at once. A failed write removes its temp
  file. Only these named fields are written: the reply's session cost, extra-usage spend and text
  are never written anywhere.
- **The status line:** `usage: 7d 21%`, or `usage: unavailable`, with ` (not written)` when the
  write failed. The command exits 0 whatever the write does.
- **Freshness:** a status line runs only when the session does something (start, a prompt, a
  reply). Leave `refreshInterval` unset: a rerun on a timer would move `read_at` while the numbers
  stay where they were. The task runs each hour on the hour while the owner is logged on; a run
  missed while the owner was away or the PC slept starts when it can, and hours with nobody logged
  on leave the file to age.

Claude Code hands `rate_limits` to the status line from version 2.1.80 on; 2.1.335 is the version
the status line was built and checked against. The `/usage` reply's `usage_report` is marked
experimental by Claude Code; 2.1.353 is the version the task was built and checked against. Nothing
pins the version.

The scripts run from the built host (`dist/`), so the install's build must include them. Nothing in
the running host process changes, so applying this needs no service restart.

## Steps

Run steps 1 and 2 from the NanoClaw project root, as the account that runs NanoClaw. Each step is
safe to re-run. Then do step 3 or step 4, not both.

### 1. Copy the scripts and tests, test and build

```bash
mkdir -p src/usage-meter
cp -p .claude/skills/add-usage-meter/resources/*.ts .claude/skills/add-usage-meter/resources/*.jsonl src/usage-meter/
pnpm exec vitest run src/usage-meter
pnpm run build
```

- `meter.test.ts` runs the status line script on hand-built payloads: both windows (extra payload
  fields must not reach the file), the seven-day window alone, no `rate_limits`, a seven-day or
  five-hour reset in the past, unrecognized replies (not JSON, a percent past its range, a string
  reset time, a reset past what a date can hold, a window with no reset time), two writes in a
  row, and a failed write.
- `usage-report.test.ts` runs the task's reader on a real `/usage` reply
  (`usage-report.fixture.jsonl`; what was replaced in it is listed in
  `resources/usage-report.fixture.md`) and on that reply changed to meet each rule in the field
  list above, on replies of shapes it does not expect, and on `unavailable_since` across writes.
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

### 3. Either: point the owner's status line at it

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

Check: start a session and send one prompt. Then, on the host, `cat <exports path>/usage-meter/usage.json`:
`status` is `ok`, `read_at` is this minute, and `seven_day.used_percent` matches `/usage`. The
status line shows `usage: 7d <n>%`. A fresh session before its first prompt shows
`usage: unavailable` and writes `status: "unavailable"`.

### 4. Or: the hourly task (Windows with WSL)

On the Windows machine, as the owner, in the owner's own logged-on session (the task runs under
the account that imports it):

1. Make the task's folder, `%USERPROFILE%\usage-meter`, and copy
   `resources/windows/usage-meter.cmd` into it. Keep it under the user profile, not under
   `%LOCALAPPDATA%`, which some apps redirect out of the scheduled task's sight.
2. In that copy, set `DISTRO`, `LINUX_USER`, `CHECKOUT` (the install's root in the distro) and
   `OUT_DIR` (the folder from step 2). `claude` must be on the owner's `PATH`, and `node` on the
   distro's default `PATH`, as in step 3.
3. Run it once by hand from that folder, and read the file before opening a Claude Code session:
   a new session runs the status line, if step 3 set one, and that rewrites the file.

   ```bat
   cd /d %USERPROFILE%\usage-meter
   usage-meter.cmd
   wsl.exe -d <distro> -u <user> -e cat <out dir>/usage.json
   ```

   `status` is `ok`, `read_at` is this minute, and `fable_used_percent` holds a number (only the
   task writes one). Then `seven_day.used_percent` and `fable_used_percent` match `/usage` typed in
   a session.
4. Import the task from `resources/windows/usage-meter-task.xml`:

   ```bat
   schtasks /Create /TN "NanoClaw usage meter" /XML <path to>\usage-meter-task.xml
   ```

   Its settings: hourly, on the hour; runs only while the user is logged on, with no stored
   password; never wakes the PC; starts a missed run as soon as it can; runs on battery; stopped
   after 5 minutes; starts in `%USERPROFILE%\usage-meter`. A console window may flash for the few
   seconds a run takes. Read them back with
   `schtasks /Query /TN "NanoClaw usage meter" /XML`.
5. If the owner's status line runs the meter (step 3), take it out once a task run has written
   `status: "ok"` with a Fable number (`REMOVE.md` step 1), so the task is the one writer.

### 5. Check the reading side

Ask each reading agent to read the file where it mounts it
(`/workspace/extra/exports/usage-meter/usage.json` through the exports root, or
`/workspace/extra/usage-meter/usage.json` for a row added in step 2) and say its `read_at`. An
agent that finds no file has no mount: look in the host log for `Additional mount REJECTED` with
`usage-meter` in it, which names the reason.

Optionally, tell the agents that read it, for example in their memory:

> The owner's weekly usage is `usage-meter/usage.json`. It is unknown when `read_at` is older than
> 6 hours, when `status` is `unavailable`, when the file is missing or does not parse, or when the
> window you need is `absent` or its `resets_at` has passed. Fable's own number,
> `fable_used_percent`, is unknown on the same rules (its reset is `fable_resets_at`) and when it
> is `unavailable`.

## Troubleshooting

- **The status line shows nothing:** run the command by hand with `echo '{}' |` in front of it. On
  Windows, `wsl.exe -l -v` shows whether the distro exists and runs.
- **`(not written)`:** the folder is missing or not writable by `<user>`. Make it (step 2).
- **Always `unavailable` from the status line:** the session has not sent a prompt yet, the login
  may have expired, or the payload's `rate_limits` changed shape. Log the payload's key names
  (never its values) to see.
- **The task's `read_at` does not move:** `schtasks /Query /TN "NanoClaw usage meter" /V /FO LIST`
  shows its status, last run time and last result. The last result is the pipe's last command,
  `wsl.exe` running the meter: `0` means the file was written, not that numbers were read (see the
  next entry). A non-zero result: run `usage-meter.cmd` by hand from its folder (step 4.3) to see
  the error (`claude` not on `PATH`, a wrong distro or path, a missing out dir). No last run at
  all: the owner was not logged on, or the task is disabled
  (`schtasks /Change /TN "NanoClaw usage meter" /Enable`).
- **Always `unavailable` from the task:** `claude` ran but gave no reply the meter reads (an
  expired login is assumed to look like this). What it printed went into the pipe, not to the
  window, so run the command alone in a terminal and read what it prints:
  `claude -p "/usage" --output-format stream-json --verbose --no-session-persistence`. If it prints
  a reply, the reply changed shape: list each line's key names, never its values.
- **`skill-sync.test.ts` fails:** make the same edit on both sides; `resources/` is the canonical
  copy.
