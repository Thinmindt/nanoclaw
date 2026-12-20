/**
 * The usage meter's entry for the hourly task (add-usage-meter skill):
 * `claude -p "/usage" --output-format stream-json --verbose --no-session-persistence | node
 * <checkout>/dist/usage-meter/usage-report-main.js <out dir>`, the out dir absolute. Writes the
 * reading and prints nothing; a failed write exits non-zero, which the task shows as its last result.
 */
import fs from 'fs';

import { writeReading } from './meter.js';
import { readingFromUsageReport } from './usage-report.js';

writeReading(process.argv[2] as string, readingFromUsageReport(fs.readFileSync(0, 'utf8'), new Date()));
