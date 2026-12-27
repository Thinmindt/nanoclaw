/**
 * What the host itself wrote into a seat's files, so the seat watch can tell
 * the host's changes from the seat's. The code that writes states each step
 * with `noteHostWrite`, right after it: a seat may write in between, so what
 * stands there later proves nothing. Outside a watched write a note is dropped.
 */
import { AsyncLocalStorage } from 'async_hooks';

import type { AnchoredDir } from './anchored-dir.js';

/** Undefined where nothing stands. */
export type Standing = { file: Uint8Array } | { link: string } | undefined;

export interface HostWrite {
  path: string;
  /** What the host found there; 'unread' when it replaced or removed it, and all below it, without looking. */
  was: Standing | 'unread';
  is: Standing;
}

const watched = new AsyncLocalStorage<{ seatId: string; writes: HostWrite[] }>();

export function noteHostWrite(path: string, was: HostWrite['was'], is: Standing): void {
  watched.getStore()?.writes.push({ path, was, is });
}

/** What stands at `name`, to be noted by a host that moves or removes it without reading a file's content. */
export function standingLink(dir: AnchoredDir, name: string): Standing | 'unread' {
  return dir.lstat(name).isSymbolicLink() ? { link: dir.readlink(name) } : 'unread';
}

export function isNotingHostWrites(seatId: string): boolean {
  return watched.getStore()?.seatId === seatId;
}

/** Run `write`, adding what it notes to `writes` as it goes, so they are there when it throws too. */
export function noteHostWritesIn<T>(seatId: string, writes: HostWrite[], write: () => Promise<T>): Promise<T> {
  return watched.run({ seatId, writes }, write);
}
