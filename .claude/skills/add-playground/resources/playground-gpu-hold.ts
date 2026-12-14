/**
 * The operator's hold on the playground's GPU. Run on the host, from the install root:
 *
 *   pnpm exec tsx scripts/playground-gpu-hold.ts on    # take the GPU back
 *   pnpm exec tsx scripts/playground-gpu-hold.ts off   # give it back
 *   pnpm exec tsx scripts/playground-gpu-hold.ts       # say which
 *
 * While the GPU is held, new --gpu runs are refused at once, and a GPU run already going is told its
 * stop time (PLAYGROUND_GPU_GRACE seconds ahead, 300 unless set) and stopped then, with its results.
 * The hold is a file in the install's data folder, so it outlasts a restart, and no agent's container
 * mounts that folder, so no agent can set or lift it. CPU runs are not affected.
 */
import fs from 'fs';

import { GPU_HOLD_FILE } from '../src/playground-tool.js';

const arg = process.argv[2];
if (arg === 'on') fs.writeFileSync(GPU_HOLD_FILE, `${new Date().toISOString()}\n`);
else if (arg === 'off') fs.rmSync(GPU_HOLD_FILE, { force: true });
else if (arg !== undefined) {
  console.error('usage: playground-gpu-hold.ts [on|off]');
  process.exit(2);
}
console.log(
  fs.existsSync(GPU_HOLD_FILE)
    ? 'The GPU is held: new --gpu runs are refused, and a running one stops at the end of its grace.'
    : 'The GPU is not held.',
);
