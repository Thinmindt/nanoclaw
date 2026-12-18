## Task scheduling (`ncl tasks`)

Use `ncl tasks` for one-shot and recurring tasks. Each task runs in its own isolated session. Its runtime prompt supplies the task-only delivery and run-log contract.

Pass `--name "<short label>"` on create to get a readable task id (e.g. `--name "sales briefing"` → `sales-briefing-a25c`); without it ids are `t-<hex>`.

Common commands:

```bash
ncl tasks create --name "ping" --prompt "Remind the user to call Dana" --process-after "tomorrow 18:00"
ncl tasks list
ncl tasks get ping-a25c        # includes run count, failures, and recent run-log lines
ncl tasks run ping-a25c         # fire once now without changing the schedule (testing)
ncl tasks update ping-a25c --prompt "New instructions"
ncl tasks pause ping-a25c
ncl tasks resume ping-a25c
ncl tasks cancel ping-a25c      # or --all as a kill switch
ncl tasks delete ping-a25c
```

Use good judgement on whether it's appropriate to check in with the user about the task prompt before task creation, and if so, whether to share verbatim or a description of it.

`--process-after` accepts UTC timestamps or naive local timestamps interpreted in the instance timezone (shown in the `<context timezone="..."/>` header).

Run `ncl tasks create --help` for schedules, options, and pre-task gate scripts (checks that run before you wake).

### Write down what a scheduled run needs, in the same turn

A task run sees only files, never this conversation. When any conversation (with the user, or a message from another agent) settles a decision or promise that changes what a scheduled run does, write it down in the same turn:

- **A one-off** goes into the file the run picks its work from, and comes out once done.
- **A standing change** goes into the task's prompt (`ncl tasks update <id> --prompt ...`), which holds for every run.

A note anywhere else does not count; a memory note may not reach a recurring run, which resumes its own session. To find that file, run `ncl tasks get <id>`: it prints the full prompt and the gate script (`ncl tasks list` only finds the id; it cuts the prompt off). Follow a prompt that points at a file or script to where the work is chosen. If no edit to a file or the prompt will make the run do it (a gate script that doesn't wake you, or a script choosing from something you don't write), say so in your reply instead of promising it. Your reply says where the change went.
