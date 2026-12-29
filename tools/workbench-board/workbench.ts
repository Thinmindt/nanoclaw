/**
 * Reads the workbench for the board: one item file by its id, and a
 * site's files (the PM's, and the plant site's in agent-share). Seats write
 * both, so every folder below the root is opened through an anchored descriptor that never follows a symlink, and only
 * real directories and regular files are read. The server never writes here.
 */
import fs from 'fs';

import { AnchoredDir } from '../../src/anchored-dir.js';

/** An item file found under one project: its bytes, or why it could not be read. */
export type Found = { bytes: Buffer } | { fault: string };

/** The largest item file read; a larger one is refused before it is read. */
export const ITEM_CAP = 256 * 1024;

/** Every `projects/<project>/items/<id>.md`, read; the caller takes exactly one or refuses. */
export function findItem(workbench: string, id: string): Found[] {
  const projects = AnchoredDir.open(workbench, ['projects']);
  if (!projects) throw new Error(`no projects folder in the workbench at ${workbench}`);
  const found: Found[] = [];
  try {
    for (const project of projects.entries()) {
      let items: AnchoredDir | null;
      try {
        items = AnchoredDir.open(workbench, ['projects', project, 'items']);
      } catch (err) {
        // A project, or its items folder, that is a link or a file holds no item the board reads.
        if (String((err as Error).message).startsWith('refusing ')) continue;
        throw err;
      }
      if (!items) continue;
      try {
        found.push({ bytes: readCapped(items, `${id}.md`, ITEM_CAP) });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') found.push({ fault: code === 'ELOOP' ? 'it is a link' : (err as Error).message });
      } finally {
        items.close();
      }
    }
  } finally {
    projects.close();
  }
  return found;
}

/** The largest site file served; a larger one is refused before it is read. */
export const SITE_CAP = 2 * 1024 * 1024;

/**
 * The bytes of the file at `segments` below `root`, every segment but the
 * last a real folder. Throws if any is missing, a link, or not a regular
 * file, or if the file is over SITE_CAP.
 */
export function readSiteFile(root: string, segments: string[]): Buffer {
  const dir = AnchoredDir.open(root, segments.slice(0, -1));
  if (!dir) throw new Error(`no folder ${segments.slice(0, -1).join('/')}`);
  try {
    return readCapped(dir, segments[segments.length - 1], SITE_CAP);
  } finally {
    dir.close();
  }
}

/**
 * The regular file `name` in `dir`, refused over `cap` bytes before it is read.
 * A seat may rewrite it meanwhile, so only the bytes the read returned are kept.
 */
function readCapped(dir: AnchoredDir, name: string, cap: number): Buffer {
  const fd = dir.openReadFd(name);
  try {
    const { size } = fs.fstatSync(fd);
    if (size > cap) throw new Error(`over ${cap} bytes`);
    const bytes = Buffer.alloc(size);
    return bytes.subarray(0, fs.readSync(fd, bytes, 0, size, 0));
  } finally {
    fs.closeSync(fd);
  }
}
