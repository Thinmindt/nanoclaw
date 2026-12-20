/**
 * The plant route's only reach into agent-share: the `plants/` folder, opened
 * by descriptor below an anchor no seat can write (`agent-share` is a seat's
 * read-write mount, and also holds pet records and private notes). No name
 * below the anchor is followed as a symlink, and only regular files are read
 * or appended. It reads `status.json` and `inbox.jsonl`, appends to
 * `inbox.jsonl`, and touches nothing else. It never creates `inbox.jsonl`:
 * that file is the plant model's side's.
 */
import { AnchoredDir } from '../../src/anchored-dir.js';

import { decideTap, parseStatus, type PlantStatus } from './plants.js';

function withPlants<T>(anchor: string, use: (plants: AnchoredDir) => T): T {
  const plants = AnchoredDir.open(anchor, ['agent-share', 'plants']);
  if (!plants) throw new Error(`no agent-share/plants folder below ${anchor}`);
  try {
    return use(plants);
  } finally {
    plants.close();
  }
}

export function readPlantStatus(anchor: string): PlantStatus {
  return withPlants(anchor, (plants) => parseStatus(plants.readFile('status.json').toString('utf8')));
}

/** One tap: appends its line to `inbox.jsonl`, or answers why not. */
export function recordTap(anchor: string, body: string, now: Date): { status: number; reply: object } {
  return withPlants(anchor, (plants) => {
    const status = parseStatus(plants.readFile('status.json').toString('utf8'));
    let inbox: string;
    try {
      inbox = plants.readFile('inbox.jsonl').toString('utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return { status: 409, reply: { error: 'plants/inbox.jsonl does not exist, and this server never creates it' } };
    }
    const decision = decideTap(body, status, inbox, now);
    if ('error' in decision) return { status: decision.status, reply: { error: decision.error } };
    plants.appendFile('inbox.jsonl', decision.line);
    return { status: 200, reply: { ts: decision.ts } };
  });
}
