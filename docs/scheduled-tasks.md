# Scheduled Tasks

Scheduled tasks run an agent prompt at a future time or on a recurring cron
schedule. Each task belongs to an agent group and runs in its own system
session, separate from normal chat sessions.

Run `ncl tasks create --help` for the complete and current CLI reference.

## Create a recurring task

From the host, pass the agent group that should own the task:

```bash
ncl tasks create \
  --group <agent-group-id> \
  --name "weekday briefing" \
  --recurrence "0 9 * * 1-5" \
  --prompt "Prepare the weekday briefing and send it to telegram"
```

The first run is calculated from the cron schedule. Cron expressions use the
NanoClaw installation timezone.

Inside an agent container, `--group` is filled in automatically with that
agent's group.

## Create a one-time task

One-time tasks use `--process-after` instead of `--recurrence`:

```bash
ncl tasks create \
  --group <agent-group-id> \
  --name "call reminder" \
  --process-after "2026-07-14T18:00:00+03:00" \
  --prompt "Remind me to call Dana"
```

`--process-after` accepts an ISO 8601 timestamp or a local time interpreted in
the installation timezone.

## Delivery and run logs

A scheduled task has no chat attached to it. If its result should reach a
user, the prompt must tell the agent where to send it. Use a destination name
available to that agent, such as `telegram` or `team-slack`.

Each run's final text is kept whole, as one line per run, in the agent's
`tasks/<task-id>.md` run log; `ncl tasks append-log` adds extra mid-run lines.
Nothing rotates the log: it grows one line per run until the task is deleted.
View run counts, failures, and the last ten log entries, each clipped to a
200-character preview, with:

```bash
ncl tasks get <task-id> --group <agent-group-id>
```

## Manage and test tasks

```bash
ncl tasks list --group <agent-group-id>
ncl tasks update <task-id> --group <agent-group-id> --prompt "New prompt"
ncl tasks pause <task-id> --group <agent-group-id>
ncl tasks resume <task-id> --group <agent-group-id>
ncl tasks cancel <task-id> --group <agent-group-id>
ncl tasks delete <task-id> --group <agent-group-id>
```

`cancel` stops the live task but keeps its history. `delete` permanently removes
the whole task series and its history.

Changing a task's `--recurrence` moves its next run to the new schedule's next
time, unless the same command sets `--process-after`.

To test a task immediately without changing its schedule:

```bash
ncl tasks run <task-id> --group <agent-group-id>
```

`run` also works while a task is paused. It queues one extra run and does not
resume the recurring schedule.

## Read-only tasks

A task created or updated with `--scope read-only` runs with a narrower set of
actions, enforced by the host whatever the task's instructions say and whatever
model provider the agent uses:

```bash
ncl tasks create --name "sweep" --prompt "Read the inbox and note what matters" \
  --recurrence "0 7 * * *" --scope read-only
```

A read-only run may write its final text to its run log, add lines to its own
run log with `ncl tasks append-log`, and run the `ncl` list, get and history
reads (`ncl tasks list`, `ncl sessions history` and the like). The host refuses
everything else it sends: messages to a channel or another agent, files,
reactions, cards, questions, requests to create an agent, install packages or
add an MCP server, and every other `ncl` command, including ones added later.
The allowed list lives in one place, `src/task-scope.ts`.

Each refusal adds one line to the run log naming what was refused and where it
was going. A refused `ncl` command fails with that reason and raises no approval
card. A refused send is marked failed once and not retried. Its tool has
already answered, so while the run's container is up the host also writes the
agent a notice at the run's first refusal, saying that every other send in the
run is refused too. The agent reads it in a turn of its own after the run's
turn. A refusal after the container stops is in the run log only.
`ask_user_question` answers with an error.

It does not stop shell commands, writes to local files (the agent's folder and
any mounted folder), or requests through the credential gateway, such as mail
labels.

The scope is stored with the task series, so every run of a recurring task
keeps it, and `ncl tasks get` and `ncl tasks list` show `scope: read-only` or
`scope: full`. `--scope full` clears it; from an agent that needs admin
approval. The hold covers only that update: an agent that may create, cancel or
delete tasks can replace a read-only task with a full one, and `ncl tasks list`
shows which scope each task has. A task on the legacy shared task thread cannot
be made read-only.

## Effort

A task may carry its own reasoning effort, one of `low`, `medium`, `high` or
`xhigh` (never `max`). Its runs start at that level instead of the agent
group's configured effort (`ncl groups config get`, field `effort`); a task
without one runs at the group's, as before:

```bash
ncl tasks create --name "nightly pass" --prompt "..." --recurrence "0 1 * * *" --effort medium
ncl tasks update <task-id> --effort high
ncl tasks update <task-id> --effort none   # back to the group's effort
```

Setting it needs no approval. It is stored with the task series, so every run
keeps it, and `ncl tasks get` and `ncl tasks list --json` show it (`effort: null`
when the task has none). A change applies from the task's next container start. A
task on the legacy shared task thread keeps its group's effort whatever it
shows, and its run log gets no effort line.

Each group has a ceiling on task effort, `xhigh` unless the operator sets a
lower one:

```bash
ncl groups config update --id <agent-group-id> --task-effort-ceiling high
ncl groups config update --id <agent-group-id> --task-effort-ceiling ""   # back to xhigh
```

From an agent the change needs admin approval. `--effort` above the ceiling is
refused. A task set before the ceiling was lowered runs at the ceiling. The
group's own `--effort` is not held to it.

Each time a task with its own effort starts a container, its run log gets a
line naming the level it started at, and the ceiling when it held the task
below its own.

## Script gates

A task can run a Bash script before waking the agent. This is useful for
frequent checks where most runs have nothing for the agent to do.

The script's last line of standard output must be JSON:

```json
{ "wakeAgent": false }
```

or:

```json
{ "wakeAgent": true, "data": { "alerts": 2 } }
```

- `wakeAgent: false` completes the run without calling the model.
- `wakeAgent: true` wakes the agent and adds `data` to its prompt.

Scripts run with Bash, a 30-second timeout, and a 1 MB output limit. The JSON
decision must be the final line written to standard output. Keep `data` small
and include only what the agent needs.

A script may run twice for one fire (a task that comes due while the agent's
last turn is closing is checked again in the next batch), so it must give the
same answer both times: leave changes such as deleting a marker to the agent.

For example, save this as `check-marker.sh`:

```bash
marker=/workspace/agent/wake-next-task

if [ -f "$marker" ]; then
  echo '{"wakeAgent": true, "data": {"reason": "marker found"}}'
else
  echo '{"wakeAgent": false}'
fi
```

Test it before scheduling, then pass its contents to `ncl`:

```bash
bash check-marker.sh

ncl tasks create \
  --group <agent-group-id> \
  --name "marker check" \
  --recurrence "*/15 * * * *" \
  --prompt "Handle the condition reported by the script, then delete /workspace/agent/wake-next-task" \
  --script "$(cat check-marker.sh)"
```

Store state that must survive between runs under `/workspace/agent`, the agent
group workspace.

Avoid putting secrets directly in task scripts. Prefer runtime credential
injection through the installed credential gateway so credentials are not stored in the task definition.

## Frequency limit

An ungated recurring task that would fire more than four times in the next 24
hours is rejected. A task with a script gate is allowed to run more often
because `wakeAgent: false` uses no model tokens.

For an intentionally frequent task that has no script, see the explicit
override in `ncl tasks create --help` and confirm the token and quota cost
before using it.

## Failed runs

A run fails when its script errors (a timeout, nonzero exit, missing decision,
or invalid JSON) or when the agent's run fails. Either cause counts.
Consecutive failed runs delay the next recurring run by 2, 4, 8, 16, 32, then
60 minutes. Further failures stay at the 60-minute delay.

On a Claude agent, a run stopped by a usage cap (out of credits, or over the
spend limit) fails at once. Its run log gets one line,
`stopped by usage cap: <cause>`, with the reset time when the provider gives
one, and `failed_runs` counts it the same minute. A rate limit is not a cap,
nor is a usage window such as the five-hour limit, even with no extra-usage
credits left: a run it stops before anything was sent stays claimed and is retried, up to
five tries with backoff. Under a
monthly cap, a frequent series reaches the eight-failure pause in about three
hours: the seven delays between its eight failures add up to 182 minutes.

After eight consecutive failed runs, NanoClaw pauses the series and writes the
reason to its run log. `ncl tasks get <task-id>` shows the task's script and
the end of its run log, where an agent run that ended in an error logged that
error. A script error, or a run that crashed, leaves no line there: run the
script by hand to see its error; a crashed run's cause is only in the
operator's logs. Its
`failed_runs` is the series' total, not the run of eight. Fix the cause, then
resume the task:

```bash
ncl tasks resume <task-id> --group <agent-group-id>
```

An agent running the command from its own container leaves `--group` off; its
own group is filled in.

A valid `wakeAgent: false` decision is a successful run. It does not trigger
failure backoff.

### Schedules that cannot be read

A stored schedule that the cron parser refuses, for example after an update that
made it stricter, pauses the task once its current run ends. The run log gets one
line with the reason and the two commands that repair it: `ncl tasks update` with
a new `--recurrence`, then `ncl tasks resume`.

## Template tasks

Agent templates can include recurring tasks and optional script gates. Template
tasks are created paused so installing a template never starts background work
without approval. See [Agent Templates](templates.md#recurring-tasks).

For implementation details, see
[Pre-Agent Scripts](agent-runner-details.md#pre-agent-scripts-tasks).
