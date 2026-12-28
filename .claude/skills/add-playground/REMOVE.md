# Remove add-playground

Run from the NanoClaw project root. Every step is safe to re-run.

## 1. Remove the command and the files

Delete the lines `import './playground.js';`, `import './restart.js';` and `import './running.js';` from
`src/cli/resources/index.ts`, then:

```bash
rm -f src/playground-tool.ts src/playground-tool.test.ts src/playground-skill-sync.test.ts
rm -f src/cli/resources/playground.ts src/cli/resources/playground-group-scope.test.ts
rm -f src/restart-warning.ts src/restart-warning.test.ts src/cli/resources/restart.ts src/cli/resources/restart.test.ts
rm -f src/cli/resources/running.ts src/cli/resources/running.test.ts
rm -rf container/playground container/playground-runner.test.ts container/playground-flux2-klein.test.ts
rm -f scripts/playground-gpu-hold.ts
```

## 2. Build, stamp and restart

```bash
pnpm run build
pnpm exec tsx scripts/upgrade-state.ts set
source setup/lib/install-slug.sh
systemctl --user restart $(systemd_unit)                 # Linux
# or: launchctl kickstart -k gui/$(id -u)/$(launchd_label)  # macOS
```

## 3. Operator leftovers

Delete the `PLAYGROUND_*` and `RUNNING_STOP_REQUESTS` lines from `.env`, the images (`docker image rm nanoclaw-playground:latest
nanoclaw-playground-gpu:latest`) and the GPU hold, if set (`rm -f data/playground-gpu-hold`). Delete the list of what was
running and the record of stops: `rm -f data/running.json data/running-stops.jsonl`.
If the model was downloaded for pictures, delete its folder (`rm -rf ~/models/flux2-klein-4b`, or wherever
`PLAYGROUND_GPU_WEIGHTS` pointed), and only after its line is out of `.env`: with the line in and the folder gone, every GPU
run fails.
Each agent's `playground/` folder of past runs is its own; leave it or delete it by hand.
