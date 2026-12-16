/**
 * The usage meter's entry, run by a Claude Code status line command:
 * `node <checkout>/dist/usage-meter/main.js <out dir>`, with the status line's JSON on stdin. Give
 * both paths absolute: the command runs from whatever folder the session is in. Prints the status
 * line text and exits 0 whatever the write does (add-usage-meter skill).
 */
import fs from 'fs';

import { runMeter } from './meter.js';

process.stdout.write(runMeter(fs.readFileSync(0, 'utf8'), process.argv[2] as string, new Date()) + '\n');
