---
name: add-playground
description: Add `ncl playground-run`, which runs an agent's Node project (or, with `--gpu`, a Python and PyTorch project on the GPU) in a sandbox container with no network, no gateway, and no mounts of the agent's, and hands back the output, a video of every frame it saved, a few stills, and any other files it wrote. Use when an agent that holds private data (mail, a calendar, private code) wants to run code it did not write, or code another agent wrote, without that code running next to its credentials.
---

# Add playground

Code that runs inside an agent's container can make requests through the credential gateway, and the
gateway injects that agent's credentials on the way out. So "it can't get out of the container" is
the wrong boundary for an agent that holds the owner's mail: code it runs has the agent's reach.
The playground moves the run somewhere with no reach at all.

The agent names a project folder and the file to start:

```bash
ncl playground-run --dir /workspace/extra/particle-life --entry main.js [--timeout 60] [--fps 30]
```

`--dir` is a folder as the agent sees it: under `/workspace/agent`, or under one of its read-only
mounts in `/workspace/extra` (another agent's project, say). The script's own arguments go in
`--args` and reach it as argv with no shell. A value that starts with `--` would be read as an `ncl`
flag, so arguments like `--seed 3` go through `--stdin-json`:

```bash
echo '{"args": ["--seed", "3"]}' | ncl playground-run --dir /workspace/extra/particle-life --entry main.js --stdin-json
```

The host reads the folder once, one level at a time by descriptor, refusing links and special files
(at most 500 files, 2 MB each, 20 MB in all; `.git` is skipped), puts a host-owned copy in a
temporary folder, and starts a fresh container from the `nanoclaw-playground` image:

- **no network** (`--network none`), so no gateway, no destination, no address of any kind;
- read-only root, no capabilities, `no-new-privileges`, the unprivileged `nobody` user;
- the memory and CPUs the operator sets (8 GB, no swap, and one CPU unless set; step 5), 256
  processes, a 256 MB `/out` and a 32 MB `/tmp`;
- the project copy read-only at `/work`, and `/ctl`, an empty folder only the host writes, read-only;
  nothing else from the host.

The image is Node 22 with its standard library, nothing else for the script, and ffmpeg for the
runner. The script runs as `node /work/<entry>` with `/out` as its working folder, for the time
limit (default 60 seconds, at most 1800), after which everything it started is killed. The runner
sets Node's heap to about three quarters of the run's memory, read from the sandbox's own cgroup, so
ordinary objects can use it. Runs from every agent share `PLAYGROUND_SLOTS` slots (1 unless the
operator sets more); with every slot taken the command is refused. The host machine needs the memory
to spare: each run can use its whole memory setting on top of the running agents, and the host
refuses a setup where every slot full at once would leave less than the operator's reserve.

The command returns at once with the run's name. Runs can last far longer than an `ncl` call waits,
and holding the host's delivery loop that long would stall every agent's replies, so the result
arrives later as a message that wakes the agent: the exit code (or "stopped at the time limit"), the
run's memory and CPUs, the last 4000 characters of output, the frame count, and the paths of the
video, the stills and the other files. The script asks the kernel to kill it first at the memory
cap (`oom_score_adj`), so the runner lives on, reads the cgroup's `memory.events` and the message says
"ran out of memory at the 8 GB cap", with what the script saved. If the kernel still kills the runner
with it, the message says so, with the run's size and no output. If the runner has not finished 180 seconds
after the time limit (a script can freeze it), the host removes the sandbox, and the message says its output
is lost.

The script saves frames in `/out` as `frame-0001.png`, `frame-0002.png`, and so on, as many as it
likes. As each one lands (once a later-numbered frame exists, so a frame still being written is never
read) the runner feeds it to ffmpeg, which builds one MP4 as the run goes, and deletes the PNG, so
`/out` never fills. The video is capped at about 10 MB, small enough for a Discord upload; a run that
reaches the cap says so. Up to 16 evenly spaced frames are kept as stills, which is what an agent can
look at; the video is for people. Only `frame-*.png` files are swept: up to 16 other files the
script leaves in `/out` (a census, a contact sheet, a run summary; plain names, 4 MB each) come back
as they are if they are data, `.png`, `.json`, `.csv` or `.txt`. Anything else is dropped and named in
the result message, since a `CLAUDE.md` or `AGENTS.md` in the agent's folder would be loaded as
instructions. Everything is written to `/workspace/agent/playground/<run>/` in the agent's own folder.
The host trusts nothing the sandbox prints: names, sizes, PNG headers and the MP4 header are
re-checked.

Which agents may call it is the operator's choice, in `.env`. The command has no resource, so it is
reachable for agents with `cli_scope=group`, like the calendar command.

### GPU runs

With `--gpu`, an agent on the operator's GPU list runs on the card, in a second image built from
`Dockerfile.gpu`: CUDA with Python 3 and PyTorch, plus Node 22 and ffmpeg for the runner. A `.py` entry
runs with `python3` (CPU runs refuse one). The posture is the same; the run adds:

- the card as a CDI device, `--device nvidia.com/gpu=all`, which is the grant (the CPU image can see the
  card too when given it). It needs the NVIDIA container toolkit's CDI spec on the host and no NVIDIA
  runtime in Docker; `--gpus all` stays failing, so do not run `nvidia-ctk runtime configure`. GPU runs
  are refused unless `PLAYGROUND_DOCKER_BIN` is Docker: Podman takes the same flag but reads the posture
  its own way;
- its own memory, `/tmp` (also HOME, where CUDA and PyTorch keep caches) and `/dev/shm` sizes, which
  count inside its memory. Its `/tmp` is mounted exec, because `torch.compile` loads the kernels it
  builds from there; CPU runs keep a noexec `/tmp`;
- the operator's model weights, read-only at `/weights`, when `PLAYGROUND_GPU_WEIGHTS` names a folder;
- the label `nanoclaw-playground-gpu`, by which the operator finds it.

One GPU run goes at a time across every agent, and it takes one of the slots, so a second `--gpu` run
is refused while CPU runs still start. The card has no memory cap of its own, and the Windows desktop
shares it.

The image also carries an example, `/examples/flux2-klein.py`, that makes one 1024x1024 picture from a text
prompt with FLUX.2 klein 4B, and the Python packages it needs, pinned with their hashes in
`requirements-gpu.txt`. `ncl playground-run --help` gives an agent the full command. The operator downloads
the model once (step 4) and sets `PLAYGROUND_GPU_WEIGHTS` (step 5); the sandbox still has no network. The
example loads the text encoder, drops it, then loads the transformer, since the card holds one but not both.
Before loading it stops with one line if there is no prompt, if a file of the model is missing, has the wrong size or can't
be read, or if too little card memory is free. It takes the free figure from `nvidia-smi`: under WSL,
PyTorch's own does not show what other programs hold. It also limits PyTorch to that figure less a margin, because
WSL lets a run that fills the card spill into Windows memory instead of failing. It can't stop a spill
caused by another program taking card memory after the start.

From the install root, the operator takes the card back with
`pnpm exec tsx scripts/playground-gpu-hold.ts on` and gives it back with `off`. The script refuses to run
anywhere else. A GPU run already told its stop time still stops then after `off`. While held, a new `--gpu` run is refused at once, also at a last check just before
its sandbox starts. A GPU run already going gets `/ctl/hold.json`, `{"stop_at": "<time>"}`,
`PLAYGROUND_GPU_GRACE` seconds ahead (300 unless set); the script finds it at `$PLAYGROUND_HOLD_FILE`.
The runner moves its deadline to the stop time if that is earlier than the time limit, stops the script
there and sends back what is in `/out`, and the message says "stopped: operator hold". If the runner
has not finished 180 seconds after the stop time, the host removes the sandbox and the output is lost.
The hold is a file in the install's data folder, which no agent's container mounts, so it outlasts a
restart and no agent can set or lift it. CPU runs are not affected.

### Planned restarts

A OneCLI gateway restart stops every seat. A NanoClaw host restart leaves the seats running but loses the
results of the playground runs in progress. Before either, on the host:

```bash
ncl restart warn --for gateway --reason "OneCLI upgrade"   # or --for host
```

It gives 5 minutes' notice, and returns when it is clear to restart:

- **For the gateway**, every working seat is told the reason and the time, to start nothing long, and to
  stop helpers and background commands that won't finish and save what they have written. A seat is
  working from when it picks a message up until it answers, and after that while a helper or a background
  command it left is running, until the turn it takes on the result is over. So a seat that leaves a
  server running makes every gateway restart wait the full 5 minutes. What a Codex seat leaves running
  isn't seen. An idle seat is not told; one that starts work during the 5 minutes is told then, with the
  time left. Seats keep taking messages. The host writes to the seat's own session, so no approval card is
  involved, but a seat may read it only once the step it is waiting on ends.
- **For the host**, no seat is told.
- **Either way**, no new playground run starts, and every run still going, CPU or GPU, gets the time in
  its hold file and is stopped then like a held GPU run, with its results. If the GPU hold gives a run a
  time too, the earlier one counts.

It is clear once every run is gone and its result sent and, for the gateway, the 5 minutes are up or no seat
was working on two looks in a row, 2 seconds apart. So it can return in seconds, or up to about 3 minutes
late while runs send their results. It prints who was working and who was warned. If it exits with an
error, it is not clear: do not restart.

After a gateway restart, or to call a restart off, run `ncl restart end`: runs may start again, and the
seats that were warned are told. A run that already has its stop time still stops then. A host restart
ends the warning by itself, and so do 30 minutes, so a forgotten one can't block runs for good. The seats
are not told then. After the 30 minutes `ncl restart end` still tells them, as long as the host has not
restarted.

### What is running, and stopping one entry

On the host, the operator lists what is running and can stop one entry of the list 5 minutes ahead:

```bash
ncl running show
ncl running stop <id> --by <who asks>
```

The list has every playground run (seat, id, start, time limit, CPU or GPU) and every conversation whose
container is up, working or idle. "Working" means the same as for a gateway restart, so a sub-agent a Codex
seat left running looks idle, and the list says so. The host also writes it to `data/running.json` every 5
seconds, with the time it was written. A file that has stopped changing means the host is down, or could not
write it: its log says why.

Only a working entry can be stopped, and always 300 seconds after the request:

- **A playground run**: the conversation that started it is told, and the run gets the time in its hold file
  and stops like a held GPU run, with its results, marked "stopped: operator hold". The earliest of a GPU
  hold, a restart and this stop counts. A new run can take the slot at once.
- **A conversation**: it is told, and stopped at that time with everything it has running, if it is still
  working then. It starts again at once with a note, "The operator stopped this job. Don't start it again
  until the operator says so.", next to the message it was working on. This relies on the agent doing what
  the note says; nothing holds the conversation.

The conversation may read the warning only once the step it is waiting on ends. A second request for the same
entry changes nothing, and a stop cannot be called off. A host restart before the time drops the stop of a
conversation: ask again.

Each stop adds two lines to `data/running-stops.jsonl`: `asked`, with who asked (`--by`), what, when and the
stop time; then how it ended, with the time: `stopped`, `ended by itself` (a run that finished first), `was not
working` (a conversation with nothing to stop then), `container was down` (after a crash, say) or `failed`. After
`container was down` the host may start the conversation again on the same message: look at the list and ask
again. An `asked` with no second line was dropped by a host restart, or its warning could not be sent.

No agent can list or stop: the host refuses both commands to any caller inside a container, and mounts neither
file, nor its own command socket, into one.

The host can also take requests to stop an entry from a file, for the workbench board, once `RUNNING_STOP_REQUESTS`
in `.env` names it (step 5). Without the setting the host reads nothing. The board has no page that writes
requests yet: until it does, a request is a line added by hand, and a real stop. Each is one line, as in
`resources/stop-request.example.jsonl`: when it was confirmed, the entry's id, kind and seat, and the login that
confirmed it. The host reads the file every 5 seconds and treats a request like `ncl running stop <id> --by
"board (<login>)"`: only a working entry on its own list, 5 minutes from when it takes the request.

- **An old request does nothing**: the host acts only on one stamped after it started and at most 20 seconds ago.
- **Each request counts once.** If the file shrinks, the host reads it from the top, and what was stamped before
  then does nothing.
- **The host log has a `Stop request` line for each**, with the outcome: `acted on`, `refused` and why, `too old`
  or `bad`. Old ones found at a start, or when the file has shrunk, are only counted, in the line `Taking stop
  requests`, which also names the file.
- **`requests_read_at`** in `data/running.json` is when the host last looked for requests. It is absent while the
  setting is unset, and stops changing when a read fails (the log says why). A missing file is not a failed read:
  it counts as no requests yet, so a mistyped path looks the same.

Whoever can write that file can stop any entry, so keep it in a folder that no agent's container can write.

## Steps

Run every step from the NanoClaw project root. Each step is safe to re-run.

### 1. Copy the tool, its command, the image and the tests

```
.claude/skills/add-playground/resources/playground-tool.ts                → src/playground-tool.ts
.claude/skills/add-playground/resources/playground-tool.test.ts           → src/playground-tool.test.ts
.claude/skills/add-playground/resources/playground-skill-sync.test.ts     → src/playground-skill-sync.test.ts
.claude/skills/add-playground/resources/playground.ts                     → src/cli/resources/playground.ts
.claude/skills/add-playground/resources/playground-group-scope.test.ts    → src/cli/resources/playground-group-scope.test.ts
.claude/skills/add-playground/resources/restart-warning.ts                → src/restart-warning.ts
.claude/skills/add-playground/resources/restart-warning.test.ts           → src/restart-warning.test.ts
.claude/skills/add-playground/resources/restart.ts                        → src/cli/resources/restart.ts
.claude/skills/add-playground/resources/restart.test.ts                   → src/cli/resources/restart.test.ts
.claude/skills/add-playground/resources/running.ts                        → src/cli/resources/running.ts
.claude/skills/add-playground/resources/running.test.ts                   → src/cli/resources/running.test.ts
.claude/skills/add-playground/resources/Dockerfile                        → container/playground/Dockerfile
.claude/skills/add-playground/resources/Dockerfile.gpu                    → container/playground/Dockerfile.gpu
.claude/skills/add-playground/resources/requirements-gpu.txt              → container/playground/requirements-gpu.txt
.claude/skills/add-playground/resources/flux2-klein.py                    → container/playground/flux2-klein.py
.claude/skills/add-playground/resources/flux2-klein-4b.files              → container/playground/flux2-klein-4b.files
.claude/skills/add-playground/resources/runner.mjs                        → container/playground/runner.mjs
.claude/skills/add-playground/resources/playground-runner.test.ts        → container/playground-runner.test.ts
.claude/skills/add-playground/resources/playground-flux2-klein.test.ts    → container/playground-flux2-klein.test.ts
.claude/skills/add-playground/resources/playground-gpu-hold.ts            → scripts/playground-gpu-hold.ts
```

```bash
R=.claude/skills/add-playground/resources
cp $R/playground-tool.ts $R/playground-tool.test.ts $R/playground-skill-sync.test.ts src/
cp $R/restart-warning.ts $R/restart-warning.test.ts src/
cp $R/playground.ts $R/playground-group-scope.test.ts $R/restart.ts $R/restart.test.ts \
  $R/running.ts $R/running.test.ts src/cli/resources/
mkdir -p container/playground && cp $R/Dockerfile $R/Dockerfile.gpu $R/runner.mjs $R/requirements-gpu.txt \
  $R/flux2-klein.py $R/flux2-klein-4b.files container/playground/
cp $R/playground-runner.test.ts $R/playground-flux2-klein.test.ts container/
cp $R/playground-gpu-hold.ts scripts/
```

### 2. Register the commands

Append to `src/cli/resources/index.ts`:

```ts
import './playground.js';
import './restart.js';
import './running.js';
```

### 3. Build and test

```bash
pnpm run build
pnpm exec vitest run src/playground-tool.test.ts src/playground-skill-sync.test.ts src/cli/resources/playground-group-scope.test.ts \
  src/restart-warning.test.ts src/cli/resources/restart.test.ts src/cli/resources/running.test.ts container/playground-runner.test.ts \
  container/playground-flux2-klein.test.ts
```

The group-scope test drives the real dispatch as a group-scoped agent, and the restart and running tests drive it as
the operator; delete a barrel line and one goes red.

### 4. Build the image

```bash
docker build -t nanoclaw-playground:latest container/playground
```

Re-run after changing the Dockerfile or `runner.mjs`. The GPU image below also carries `runner.mjs`, and the
picture example with its file list and packages, so rebuild it after a change to any of them. Then check
the sandbox really has no network:

```bash
docker run --rm --network none --entrypoint node nanoclaw-playground:latest \
  -e "fetch('https://example.com').then(() => console.log('REACHED'), (e) => { console.error(e.cause?.code ?? e); process.exit(1); })"
```

This must fail with a network error and never print `REACHED`.

For GPU runs only, on a host with an NVIDIA card, its driver, and the NVIDIA container toolkit's CDI
spec (`nvidia-ctk cdi list` names `nvidia.com/gpu=all`), build the GPU image too (several GB):

```bash
docker build -f container/playground/Dockerfile.gpu -t nanoclaw-playground-gpu:latest container/playground
```

Its base pins a CUDA version; the Windows or Linux driver must support it (`nvidia-smi`'s CUDA version).
The build fails if a package is not in `requirements-gpu.txt`, if PyTorch or its CUDA is not the version the
Dockerfile names, or if a name the example imports is gone.

For pictures, download FLUX.2 klein 4B (Apache 2.0) on the host. It takes 16 GB. On WSL, check the free space
of the Windows drive that holds the distro, not `df`, and keep the folder on the Linux disk, not under `/mnt/c`:

```bash
MODEL=~/models/flux2-klein-4b
LIST=container/playground/flux2-klein-4b.files
URL=https://huggingface.co/black-forest-labs/FLUX.2-klein-4B/resolve/e7b7dc27f91deacad38e78976d1f2b499d76a294
cut -d ' ' -f 3 $LIST | while read -r file; do
  curl -fL --retry 5 -C - --create-dirs -o "$MODEL/$file" "$URL/$file" || break
done
awk '{print $1 "  " $3}' $LIST | (cd "$MODEL" && sha256sum --check)
chmod -R a+rX "$MODEL"
```

The list names one fixed revision's safetensors and config files, each with its checksum and size. Every line
of the check must end in `OK`: the example compares only names and sizes, so nothing later catches a wrong
file of the right size. If the download stops, run it again and it goes on where it stopped. If a line then
still ends in `FAILED`, delete that file and run it again. The sandbox's user, 65534, must be able to read every
file and folder, which the `chmod` sees to.

The folder must hold the model and nothing else. Every agent on the GPU list can read all of it at `/weights`
and bring files back, and the host does not check what is inside.

### 5. Choose the agents

Add to `.env` the agent group ids that may use it (`ncl groups list`), comma-separated:

```
PLAYGROUND_AGENT_GROUPS=<group-id>[,<group-id>...]
```

`PLAYGROUND_IMAGE` and `PLAYGROUND_DOCKER_BIN` override the image tag and the docker binary.
`PLAYGROUND_SLOTS` is how many runs may go at once across every agent, 1 by default. Each run's size:

- `PLAYGROUND_MEMORY`: a docker size with a `g` or `m` suffix (`16g`, `512m`), at least `512m`;
  `8g` by default. Swap is held to the same figure, so a run gets no swap.
- `PLAYGROUND_CPUS`: a number above 0 and at most the machine's CPU count (`8`, `2.5`); `1` by default.
- `PLAYGROUND_MEMORY_RESERVE`: memory kept for the host and the agents, the same format; none by
  default.

GPU runs, all optional:

- `PLAYGROUND_GPU_AGENT_GROUPS`: the agent group ids that may ask for `--gpu`, comma-separated; none by
  default. Each must also be in `PLAYGROUND_AGENT_GROUPS`.
- `PLAYGROUND_GPU_IMAGE`: the GPU image tag, `nanoclaw-playground-gpu:latest` by default.
- `PLAYGROUND_GPU_MEMORY`: a GPU run's memory, the same format; `PLAYGROUND_MEMORY` by default.
- `PLAYGROUND_GPU_TMP` and `PLAYGROUND_GPU_SHM`: the sizes of a GPU run's `/tmp` and `/dev/shm`, `4g`
  and `2g` by default; they count inside its memory.
- `PLAYGROUND_GPU_WEIGHTS`: a host folder of model weights, mounted read-only at `/weights`; none by
  default. For pictures, the full path of the model's folder from step 4. Make the folder first: with the line in
  and the folder gone, Docker refuses every GPU run.
- `PLAYGROUND_GPU_GRACE`: the seconds a running GPU run has between a hold and its stop, 300 by default.

To take the workbench board's requests to stop an entry ("What is running" above), optional:

```
RUNNING_STOP_REQUESTS=<the board's BOARD_EXPORTS>/board/stop-requests.jsonl
```

The host reads this setting when it starts.

The host refuses any call while (`PLAYGROUND_SLOTS` − 1) × `PLAYGROUND_MEMORY`, plus the larger of
`PLAYGROUND_MEMORY` and `PLAYGROUND_GPU_MEMORY`, plus `PLAYGROUND_MEMORY_RESERVE`, is more than the
memory the machine reports (on WSL, a little under the `.wslconfig` figure). Each result names the
memory and CPUs its run got.

### 6. Mark the install reviewed and restart

```bash
pnpm exec tsx scripts/upgrade-state.ts set
source setup/lib/install-slug.sh
systemctl --user restart $(systemd_unit)                 # Linux
# or: launchctl kickstart -k gui/$(id -u)/$(launchd_label)  # macOS
```

A restart drops chat messages sent while the host is down on channels that do not replay them;
warn the owner first.

### 7. Try it

Ask the agent to run a short Node script that saves frames:

> Write a Node script, standard library only, that moves 50 dots around a 200x200 image for 300
> steps, saving each step as frame-0001.png, frame-0002.png and so on (zlib is built in), plus a
> summary.json, then run it with `ncl playground-run`.

It should come back with exit 0, 300 frames, a video, some stills and `summary.json` under
`/workspace/agent/playground/`. Then ask it to run a script that calls `fetch('https://example.com')`;
that must fail.

If the host restarts during a run, the sandbox still stops at its time limit, but the result is
lost; the agent can start the run again. A planned restart avoids this ("Planned restarts" above). A hold
does not reach a GPU run the restart cut off. To free the card at once, list the GPU sandboxes, the only
kind with the GPU label, from the install root:

```bash
docker ps --filter name=nanoclaw-playground- --filter label=nanoclaw-playground-gpu --format '{{.Names}}'
source setup/lib/install-slug.sh
systemctl --user show --timestamp=utc -p ActiveEnterTimestamp $(systemd_unit)   # the host's last start, UTC
```

Each name carries the run's UTC start time, `nanoclaw-playground-2026-12-14t02-29-40-753z-<id>` for
02:29:40 UTC. `docker rm -f <name>` only a sandbox that started before the host's last start: one started
after it belongs to the running host, and the hold stops it at the end of its grace with its results.
If none started before, a later run's leftover sweep has already freed the card. (Not `--filter
ancestor=`: it misses a sandbox whose image tag was rebuilt since, as a deploy does.)

Each run's log and frames stay under `/workspace/agent/playground/<run>/`; the newest 10 runs are
kept and older ones removed. Inside the sandbox the script and the runner share one user, so a
script can fake its own results; the host re-checks every frame and writes nothing outside the
run's folder, so faking only misleads about that run.

## Troubleshooting

- **"not allowed to use the playground"**: the group id is not in `PLAYGROUND_AGENT_GROUPS`.
- **"Unable to find image"**: step 4 was not run on this host.
- **"PLAYGROUND_SLOTS (…) runs at PLAYGROUND_MEMORY (…), one of them at PLAYGROUND_GPU_MEMORY (…) if
  larger, + PLAYGROUND_MEMORY_RESERVE (…) is … MiB"**: the runs and the reserve don't fit the
  machine's memory. Lower one of them, or give the machine more memory first.
- **"not allowed to use the GPU"**: the group id is not in `PLAYGROUND_GPU_AGENT_GROUPS`.
- **"The operator has taken the GPU back"**: the hold is on; `pnpm exec tsx scripts/playground-gpu-hold.ts off`,
  run from the install root, lifts it.
- **"A restart of the … is planned"**: `ncl restart warn` is in force until the time it names;
  `ncl restart end` lifts it.
- **A `--gpu` run fails at start with a CDI error**: the toolkit's CDI spec is missing or stale (after
  a driver update); `nvidia-ctk cdi list` should name `nvidia.com/gpu=all`.
- **Every `--gpu` run fails with "bind source path does not exist"**: `PLAYGROUND_GPU_WEIGHTS` names a folder that
  is gone. Put it back, or take the line out of `.env`.
- **"No picture: …"**: the example's own line says what is wrong with the model's files or the card.
- **"every playground slot is taken"**: `PLAYGROUND_SLOTS` runs are already going; ask again when
  one finishes.
- **No frames**: the script must save them in its working folder (`/out`), not a subfolder, as
  `frame-NNNN.png`, PNG only. Stills over 1 MB are left out; they still go into the video.
- **Video stops early**: it reached its 10 MB cap. Use a smaller frame, a lower `--fps`, or fewer
  frames.

## Removing

See `REMOVE.md`.
