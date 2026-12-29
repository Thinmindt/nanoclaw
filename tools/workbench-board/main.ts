/**
 * Starts the board on 127.0.0.1:PORT and logs the commit it runs, which the
 * deploy step checks against main. Particle Life gets a listener of its own.
 */
import { execFileSync } from 'node:child_process';

import { startParticleLife } from './particle-life.js';
import { createBoardServer, readSettings, startLine } from './server.js';

/** Tailscale Serve on Windows proxies the board's HTTPS port here, and Particle Life's to the next. */
const PORT = 8792;
const PARTICLE_LIFE_PORT = 8793;

const config = readSettings(process.env);
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();

createBoardServer(config).listen(PORT, '127.0.0.1', () => {
  console.log(startLine(PORT, config.host, commit));
});
startParticleLife(config.particleLife, PARTICLE_LIFE_PORT);
