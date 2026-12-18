/**
 * Starts the board on 127.0.0.1:PORT and logs the commit it runs, which the
 * deploy step checks against main.
 */
import { execFileSync } from 'node:child_process';

import { createBoardServer, readSettings } from './server.js';

/** Tailscale Serve on Windows proxies the board's HTTPS port here. */
const PORT = 8792;

const config = readSettings(process.env);
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();

createBoardServer(config).listen(PORT, '127.0.0.1', () => {
  console.log(`workbench-board: listening on 127.0.0.1:${PORT} for ${config.host}, commit ${commit}`);
});
