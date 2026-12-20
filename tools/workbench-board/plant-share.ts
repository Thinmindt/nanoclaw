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

/** status.json is a seat's to write; a larger one is refused rather than read into memory. */
const STATUS_CAP = 4 * 1024 * 1024;

/**
 * The inbox only grows (the fold never trims it), so a tap reads its end: far
 * more than a day's page taps (50 lines of at most 300 bytes), and its last byte.
 */
const INBOX_TAIL = 64 * 1024;

function withPlants<T>(anchor: string, use: (plants: AnchoredDir) => T): T {
  const plants = AnchoredDir.open(anchor, ['agent-share', 'plants']);
  if (!plants) throw new Error(`no agent-share/plants folder below ${anchor}`);
  try {
    return use(plants);
  } finally {
    plants.close();
  }
}

function readAt(fd: number, start: number, length: number): string {
  const buffer = Buffer.alloc(length);
  fs.readSync(fd, buffer, 0, length, start);
  return buffer.toString('utf8');
}

function readStatus(plants: AnchoredDir): PlantStatus {
  const fd = plants.openReadFd('status.json');
  try {
    const { size } = fs.fstatSync(fd);
    if (size > STATUS_CAP) throw new Error(`plants/status.json is over ${STATUS_CAP} bytes`);
    return parseStatus(readAt(fd, 0, size));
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
      const { size } = fs.fstatSync(fd);
      const tail = readAt(fd, Math.max(0, size - INBOX_TAIL), Math.min(size, INBOX_TAIL));
      const decision = decideTap(body, status, tail, ts);
      if ('error' in decision) return { status: decision.status, reply: { error: decision.error } };
      // A failed write is not taken back. Truncating to the size read above could cut a line another writer
      // appended in between. A tap line is one write of under 256 bytes to a local file, so only a full disk
      // or a signal can cut it short; the page then says "not recorded", and page.py folds or skips what landed.
      fs.writeFileSync(fd, decision.line);
      return { status: 200, reply: { ts: decision.ts } };
    } finally {
      fs.closeSync(fd);
    }
  });
}
