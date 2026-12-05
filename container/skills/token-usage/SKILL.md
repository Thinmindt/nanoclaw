---
name: token-usage
description: Show the raw token counts of your current Claude session, the main thread and your subagents apart. Use when asked what your work costs in tokens, or to compare your usage with another seat's. Claude seats only.
---

# Token usage

```bash
bun /app/src/usage/cli.ts --session
```

It reads your current session's transcript and prints one line for the main thread and one for
your subagents together (workflow agents included): the number of model calls and the four raw
token counts, input, output, cache write and cache read. The first line gives the local time of
the session's first and last main-thread call, and the time zone. Nothing else from the
transcript is printed.

```
Session 5e55a0d0-…, calls from 2026-11-28 08:00 to 2026-12-05 09:05 (Europe/London): raw token counts (no weighting, no pricing)
Main thread: calls 412; input 1,203, output 96,410, cache write 310,552, cache read 21,904,118
Subagents (3 transcripts): calls 88; input 240, output 12,007, cache write 95,113, cache read 2,450,906
```

- **Raw counts only.** No weighting between the kinds, no price, nothing about the session or
  weekly limit. Cache reads are usually most of the volume; say which kind you mean when you
  quote a number.
- **The whole current session, not today.** A session often runs for days: until its transcript
  is rotated when the container starts, until a `/clear`, or until a stale session is dropped.
  The totals cover the span on the first line, so they do not answer "what did today cost"; say
  the span when you quote them. Earlier sessions are not counted.
- **A `Warning:` line** means some transcript lines or entries could not be read, so the counts may
  be short. Report it with the numbers.
- **Claude seats only.** On a Codex seat there is no Claude transcript, and the command prints one
  line saying so and exits nonzero. The native `/usage`, `/cost` and `/stats` are different
  commands.
