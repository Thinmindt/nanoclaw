/**
 * The operator's hold on the playground's GPU. Run on the host, from the install root:
 *
 *   pnpm exec tsx scripts/playground-gpu-hold.ts on    # take the GPU back
 *   pnpm exec tsx scripts/playground-gpu-hold.ts off   # give it back
 *   pnpm exec tsx scripts/playground-gpu-hold.ts       # say which
 *
 * While the GPU is held, new --gpu runs are refused at once. A GPU run already going is told its stop
 * time, PLAYGROUND_GPU_GRACE seconds ahead (300 unless set), and is stopped then, with its results.
 * The hold is a file in the install's data folder. It outlasts a restart, and no agent's container
 * mounts that folder, so no agent can set or lift it. CPU runs are not affected. (`ncl restart warn` holds
 * every run, for a planned restart.)
 */
import fs from 'fs';

import { CENTRAL_DB_PATH } from '../src/config.js';
import { GPU_HOLD_FILE } from '../src/playground-tool.js';

// The host reads the hold in its own data folder; anywhere else this would set or clear a file nothing reads.
if (!fs.existsSync(CENTRAL_DB_PATH)) {
  console.error(`No install here: ${CENTRAL_DB_PATH} is missing. Run it from the install root.`);
  process.exit(1);
}
const arg = process.argv[2];
if (arg === 'on') fs.writeFileSync(GPU_HOLD_FILE, `${new Date().toISOString()}\n`);
else if (arg === 'off') fs.rmSync(GPU_HOLD_FILE, { force: true });
else if (arg !== undefined) {
  console.error('usage: playground-gpu-hold.ts [on|off]');
  process.exit(2);
}
console.log(
  fs.existsSync(GPU_HOLD_FILE)
    ? `The GPU is held (${GPU_HOLD_FILE}): new --gpu runs are refused, and a running one stops at the end of its grace.`
    : `The GPU is not held (${GPU_HOLD_FILE}). A GPU run already told its stop time still stops then.`,
);
