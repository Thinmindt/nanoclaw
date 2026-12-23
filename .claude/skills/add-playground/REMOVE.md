# Remove add-playground

Run from the NanoClaw project root. Every step is safe to re-run.

## 1. Remove the command and the files

Delete the lines `import './playground.js';` and `import './restart.js';` from
`src/cli/resources/index.ts`, then:

```bash
rm -f src/playground-tool.ts src/playground-tool.test.ts src/playground-skill-sync.test.ts
rm -f src/cli/resources/playground.ts src/cli/resources/playground-group-scope.test.ts
rm -f src/restart-warning.ts src/restart-warning.test.ts src/cli/resources/restart.ts src/cli/resources/restart.test.ts
rm -rf container/playground container/playground-runner.test.ts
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

Delete the `PLAYGROUND_*` lines from `.env`, the images (`docker image rm nanoclaw-playground:latest
nanoclaw-playground-gpu:latest`) and the GPU hold, if set (`rm -f data/playground-gpu-hold`).
Each agent's `playground/` folder of past runs is its own; leave it or delete it by hand.
