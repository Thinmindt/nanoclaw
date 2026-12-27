/**
 * What the host itself wrote into a seat's files, so the seat watch can tell
 * the host's changes from the seat's. The code that writes states each step
 * with `noteHostWrite`, right after it: a seat may write in between, so what
 * stands there later proves nothing. Outside a watched write a note is dropped.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type fs from 'fs';

import type { AnchoredDir } from './anchored-dir.js';

/**
 * Of a seat's settings or instruction file. The seat watch goes by the size and change time of a larger one,
 * and at a spawn a larger settings file that the host would check is moved aside, unread.
 */
export const MAX_NAMED_BYTES = 1024 * 1024;

/** Undefined where nothing stands. */
export type Standing =
  { file: Uint8Array } | { large: { size: number; ctimeMs: number } } | { link: string } | undefined;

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

/** A regular file at `name`, read unless it is too large. */
export function standingFile(dir: AnchoredDir, name: string): { file: Buffer } | { large: fs.Stats } | undefined {
  const stat = dir.lstat(name);
  if (!stat.isFile()) return undefined;
  return stat.size > MAX_NAMED_BYTES ? { large: stat } : { file: dir.readFile(name) };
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
