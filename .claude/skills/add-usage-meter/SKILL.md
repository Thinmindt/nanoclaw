---
name: add-usage-meter
description: Let chosen agents read the owner's weekly Claude plan usage (seven-day percent used, its reset time, and Fable's own weekly percent) from a file that an hourly Windows scheduled task writes by running Claude Code's own `/usage` under the owner's login. For Windows with NanoClaw in WSL only. Use when an agent that plans work against the usage limit (a Project Manager, an Architect) should read the meter without the owner sending screenshots.
---

# Add usage meter

One writer fills the file: an hourly Windows scheduled task. It runs
`claude -p "/usage" --output-format stream-json --verbose --no-session-persistence` under the
owner's login while the owner is logged on, and pipes the reply straight into the meter in WSL. The
reply's `usage_report` carries the plan's rows, Fable's weekly row among them. `/usage` is a local
command: on Claude Code 2.1.353 the reply counted no turns, cost or tokens, and
`--no-session-persistence` keeps it from leaving a transcript that would hold the reply.

This is written and tried for Windows with NanoClaw in a WSL distro only. On Linux and macOS this
skill has no writer.

Nothing in an agent calls out for the numbers and no agent holds the owner's login. A reader must
treat an old file as unknown.

- **The file,** `<out dir>/usage.json`, JSON with these fields only:
  - `status`: `ok`, or `unavailable` for a reply with no `usage_report` or no all-models weekly row
    (a reply it does not recognize, Claude Code's own error text, an empty reply); an all-models or
    session row whose percent is not a number or whose reset is not a date; an all-models reset
    that has passed or is more than 7 days out; a session reset more than 5 hours out; or a reply
    of any shape the reader does not expect. An unavailable reading carries no number, even if the
    last one was good.
  - `read_at`: when the script ran, from its own clock in the distro, never from the reply or a
    model.
  - `numbers_as_of` (ok only): when the numbers were read; the same as `read_at`.
  - `unavailable_since` (unavailable only): when the numbers went missing. A run that replaces an
    unavailable file keeps that file's time; over an ok file, a missing one or one that does not
    parse, it is this run's.
  - `seven_day` (ok only): `{ "used_percent": <number>, "resets_at": "<ISO time>" }`.
  - `five_hour` (ok only): the same shape, or `"absent"` when the reply has no session row, or that
    row's reset is null or has passed. A missing window is never written as zero.
  - `fable_used_percent`: Fable's weekly percent on an ok reading, with `fable_resets_at` (an ISO
    time) beside it. It is `"unavailable"` when the reading is, when the reply has no Fable weekly
    row, or when that row's percent is not a number or its reset is not a date, has passed or is
    more than 7 days out.
  - `claude_code_version`: the version in the reply's init event, or `unknown`.
- **The write:** a temp file with a unique name in the same folder, renamed into place, so a
  reader never sees half a file, even when a run by hand meets the task's. A failed write removes
  its temp file. Only these named fields are written: the reply's session cost, extra-usage spend
  and text are never written anywhere.
- **Freshness:** the task runs each hour on the hour while the owner is logged on. A run missed
  while the owner was away or the PC slept starts when it can, and hours with nobody logged on
  leave the file to age.

Claude Code marks the reply's `usage_report` as experimental; 2.1.353 is the version the task was
built and checked against. Nothing pins the version.

The scripts run from the built host (`dist/`), so the install's build must include them. Nothing in
the running host process changes, so applying this needs no service restart.

## Steps

Run steps 1 and 2 from the NanoClaw project root, as the account that runs NanoClaw. Each step is
safe to re-run.

### 1. Copy the scripts and tests, test and build

An earlier version of this skill also had a status line writer. If the owner's Claude Code settings
(`~/.claude/settings.json`, or the source it is generated from) have a `statusLine` that runs
`dist/usage-meter/main.js`, put back the one it replaced, or delete the entry if there was none.
The first command below deletes that writer's files; the build never removes old output from
`dist/`. Do not delete the whole of `dist/usage-meter` instead: the build is incremental and may
not write unchanged files again.

```bash
rm -f {src,dist}/usage-meter/{main,meter.test}.*
mkdir -p src/usage-meter
cp -p .claude/skills/add-usage-meter/resources/*.ts .claude/skills/add-usage-meter/resources/*.jsonl src/usage-meter/
pnpm exec vitest run src/usage-meter
pnpm run build
```

- `usage-report.test.ts` runs the task's reader on a real `/usage` reply
  (`usage-report.fixture.jsonl`; what was replaced in it is listed in
  `resources/usage-report.fixture.md`) and on that reply changed to meet each rule in the field
  list above, on replies of shapes it does not expect, on `unavailable_since` across writes, on two
  writes in a row and on a failed write.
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

### 3. Set up the hourly task

On the Windows machine, as the owner, in the owner's own logged-on session (the task runs under
the account that imports it):

1. Make the task's folder, `%USERPROFILE%\usage-meter`, and copy
   `resources/windows/usage-meter.cmd` into it. Keep it under the user profile, not under
   `%LOCALAPPDATA%`, which some apps redirect out of the scheduled task's sight.
2. In that copy, set `DISTRO`, `LINUX_USER`, `CHECKOUT` (the install's root in the distro) and
   `OUT_DIR` (the folder from step 2). `claude` must be on the owner's `PATH`. `wsl.exe -e`
   runs `node` with no shell, so `node` must be on the distro's default `PATH` (`/usr/bin/node`,
   not a version manager's shim).
3. Run it once by hand from that folder, and read the file:

   ```bat
   cd /d %USERPROFILE%\usage-meter
   usage-meter.cmd
   wsl.exe -d <distro> -u <user> -e cat <out dir>/usage.json
   ```

   `status` is `ok`, `read_at` is this minute, and `fable_used_percent` holds a number. Then
   `seven_day.used_percent` and `fable_used_percent` match `/usage` typed in a session.
4. Import the task from `resources/windows/usage-meter-task.xml`:

   ```bat
   schtasks /Create /TN "NanoClaw usage meter" /XML <path to>\usage-meter-task.xml
   ```

   Its settings: hourly, on the hour; runs only while the user is logged on, with no stored
   password; never wakes the PC; starts a missed run as soon as it can; runs on battery; stopped
   after 5 minutes; starts in `%USERPROFILE%\usage-meter`. A console window may flash for the few
   seconds a run takes. Read them back with
   `schtasks /Query /TN "NanoClaw usage meter" /XML`.

### 4. Check the reading side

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

- **`read_at` does not move:** `schtasks /Query /TN "NanoClaw usage meter" /V /FO LIST`
  shows its status, last run time and last result. The last result is the pipe's last command,
  `wsl.exe` running the meter: `0` means the file was written, not that numbers were read (see the
  next entry). A non-zero result: run `usage-meter.cmd` by hand from its folder (step 3.3) to see
  the error (`claude` not on `PATH`, a wrong distro or path, a missing out dir). No last run at
  all: the owner was not logged on, or the task is disabled
  (`schtasks /Change /TN "NanoClaw usage meter" /Enable`).
- **Always `unavailable`:** `claude` ran but gave no reply the meter reads (an
  expired login is assumed to look like this). What it printed went into the pipe, not to the
  window, so run the command alone in a terminal and read what it prints:
  `claude -p "/usage" --output-format stream-json --verbose --no-session-persistence`. If it prints
  a reply, the reply changed shape: list each line's key names, never its values.
- **`skill-sync.test.ts` fails:** make the same edit on both sides; `resources/` is the canonical
  copy.
