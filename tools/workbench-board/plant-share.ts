/**
 * The plant route's only reach into agent-share: the `plants/` folder, opened
 * by descriptor below an anchor no seat can write (`agent-share` is a seat's
 * read-write mount, and also holds pet records and private notes). No name
 * below the anchor is followed as a symlink, and only regular files are read
 * or appended. It reads `status.json` and `inbox.jsonl`, appends to
 * `inbox.jsonl`, and touches nothing else. It never creates `inbox.jsonl`:
 * that file is the plant model's side's.
 */
import fs from 'fs';

import { AnchoredDir } from '../../src/anchored-dir.js';

import { decideTap, localIsoTime, parseStatus, type PlantStatus } from './plants.js';

/** Both files are a seat's to write; a larger one is refused rather than read into memory. */
const FILE_CAP = 4 * 1024 * 1024;

function withPlants<T>(anchor: string, use: (plants: AnchoredDir) => T): T {
  const plants = AnchoredDir.open(anchor, ['agent-share', 'plants']);
  if (!plants) throw new Error(`no agent-share/plants folder below ${anchor}`);
  try {
    return use(plants);
  } finally {
    plants.close();
  }
}

function readCapped(fd: number, name: string): string {
  const { size } = fs.fstatSync(fd);
  if (size > FILE_CAP) throw new Error(`plants/${name} is over ${FILE_CAP} bytes`);
  const buffer = Buffer.alloc(size);
  fs.readSync(fd, buffer, 0, size, 0);
  return buffer.toString('utf8');
}

function readStatus(plants: AnchoredDir): PlantStatus {
  const fd = plants.openReadFd('status.json');
  try {
    return parseStatus(readCapped(fd, 'status.json'));
  } finally {
    fs.closeSync(fd);
  }
}

export function readPlantStatus(anchor: string): PlantStatus {
  return withPlants(anchor, readStatus);
}

/** One tap: appends its line to `inbox.jsonl`, or answers why not. */
export function recordTap(anchor: string, body: string, now: Date): { status: number; reply: object } {
  return withPlants(anchor, (plants) => {
    const status = readStatus(plants);
    let fd: number;
    try {
      fd = plants.openAppendFd('inbox.jsonl');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return { status: 409, reply: { error: 'plants/inbox.jsonl does not exist, and this server never creates it' } };
    }
    try {
      const ts = localIsoTime(now, -now.getTimezoneOffset());
      const decision = decideTap(body, status, readCapped(fd, 'inbox.jsonl'), ts);
      if ('error' in decision) return { status: decision.status, reply: { error: decision.error } };
      fs.writeFileSync(fd, decision.line);
      return { status: 200, reply: { ts: decision.ts } };
    } finally {
      fs.closeSync(fd);
    }
  });
}
