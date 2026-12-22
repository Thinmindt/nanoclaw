import fs from 'fs';

const DEFAULT_HEARTBEAT_PATH = '/workspace/.heartbeat';

/**
 * The heartbeat location is deployment-configurable via
 * NANOCLAW_HEARTBEAT_PATH for setups that relocate the workspace heartbeat.
 * Unset = today's path, byte-identical. Read per call so the container env,
 * not import order, decides.
 */
export function heartbeatPath(): string {
  return process.env.NANOCLAW_HEARTBEAT_PATH || DEFAULT_HEARTBEAT_PATH;
}

// The latest stamp: a later touch never stamps earlier, so a stamp set past
// a claim (poll-loop.ts) stays past it.
let lastStampMs = 0;

/** Stamp the heartbeat with `at`, now by default. A missing file is created, stamped now. */
export function touchHeartbeat(at = new Date()): void {
  const heartbeat = heartbeatPath();
  lastStampMs = Math.max(lastStampMs, at.getTime());
  const stamp = new Date(lastStampMs);
  try {
    fs.utimesSync(heartbeat, stamp, stamp);
  } catch {
    try {
      fs.writeFileSync(heartbeat, '');
    } catch {
      // Parent may not exist in tests.
    }
  }
}
