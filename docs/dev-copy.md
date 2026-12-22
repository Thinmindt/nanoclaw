# The dev-copy check

A check that needs a running install, such as a message answered, one agent asking another, or
a task firing, can be run against one commit without touching any real install. The
`dev-copy` workflow takes the commit and a GitHub machine that exists only for that run. It
installs NanoClaw from a fresh clone at that commit and starts test agents. A stub stands in
for the model. The workflow then says whether the agents answer.

Green means **this commit works**. It does not mean this commit is safe.

## Start it

Push the commit to the fork; a branch with no pull request is enough. Then start the workflow
from `main`, with the full 40-character commit id:

```bash
gh workflow run dev-copy.yml --repo <owner>/<repo> --ref refs/heads/main -f commit=$(git rev-parse HEAD)
```

or **Actions → dev-copy → Run workflow** on GitHub. Anything but a full commit id is refused
before the job does anything else. The first runs took under 5 minutes, the broken versions
too. Each step has its own time limit, with room for a slow machine, and together they stay
under the job's 40 minutes, so a step's own limit fires first.

## When to use it

Before the pull request, for a change whose test is a running install, not a unit test:
routing, delivery, the terminal channel, agent-to-agent messages, scheduled tasks, setup's
steps, the container image, the gateway wiring. A change the host suite already covers does not
need it.

## What it does

`scripts/dev-copy/driver.sh` runs these steps, each with a time limit:

1. **clone**: a fresh clone at exactly the commit; the log prints the commit.
2. **install**, **build**: `pnpm install --frozen-lockfile`, `pnpm run build`.
3. **setup-environment**, **setup-container**, **setup-gateway**, **setup-gateway-auth**,
   **setup-mounts**: setup one step at a time (`setup/index.ts --step`), with no question
   asked. The gateway is a fresh OneCLI on the same machine. Its only model key is made up for
   the run and points at the stub.
4. **start**: the service step, then the host's terminal-channel socket.
5. **agents**: two test agents with routes to each other, both from `scripts/dev-copy/persona.md`.
6. **answer**: a message on the terminal channel (`src/channels/cli.ts`) is answered, the stub
   saw only the gateway's key, and no file of the install holds that key.
7. **agent-to-agent**: the first agent asks the second and relays its answer.
8. **task**: a one-shot scheduled task fires and reports.
9. **gateway-off**: with the gateway stopped, a message gets no answer and nothing reaches
   the stub. This shows the host will not run an agent without its gateway; step 6 is what
   shows the model call goes through it.

The run ends with one line: `VERDICT: pass`, or `VERDICT: fail at <step>: <reason>` followed by
the last lines of that step's output and of the host log, the stub's last requests and the
logs of any agent container still running. An agent container that has exited is already gone
(it runs with `--rm`); the host log has what it left. A step stopped at its time limit exits
124, or 137 if it had to be killed.

## What a green run does not cover

How a real model behaves, live state, real Discord delivery, devices, the live restart, gateway
grant changes, and the live machine's memory and Docker.

The commit under test runs as the job's own user, which on a GitHub machine has sudo and
Docker. It could change the check's files on that machine or fake the verdict. It could also
reach the job's access to the Actions cache. A run started from `main` holds write access to
`main`'s cache, and the CI workflows restore that cache on every pull request and every push
to `main`. So a hostile commit could leave code that later CI runs pick up. Start the check
only on a commit whose code you would let run in `main`'s CI: your own branch, not someone
else's pull request. The check proves that an honest commit works, not that a commit is
harmless.

## Where the check comes from

A run started by hand uses the workflow, driver and stub from `main`. Only the code under test
comes from the commit, so a commit that changes the driver cannot change its own verdict.

A pull request that changes the check's own files (`.github/workflows/dev-copy.yml`,
`scripts/dev-copy/`) runs it too, because a workflow can be started by hand only once it is on
`main`. That run checks the pull request's head, and beside it three broken versions made by
the patches in `scripts/dev-copy/broken/`:

| Patch | Must fail at |
|-------|--------------|
| `no-build.patch` | build |
| `no-start.patch` | start |
| `no-answer.patch` | answer |

`no-answer.patch` also makes the commit's own driver always pass. The verdict still comes from
the driver the workflow checked out, so that case shows the fence holds. On such a pull request
the check's files come from the pull request itself. When a patch stops applying because the
code it touches moved, make it again against the new code.

## Known limits

- The OneCLI installer is fetched at the pinned version with no hash, as on a real install
  (`.claude/skills/add-onecli/scripts/setup.ts`).
- The stub listens on the machine at `host.docker.internal`, a private address. OneCLI 2.x
  refuses private destinations unless `GATEWAY_ALLOW_PRIVATE_DESTINATIONS` names them, so a
  move of the gateway pin to 2.x has to set that for this check.
- No cache is saved, so every run installs from nothing.
