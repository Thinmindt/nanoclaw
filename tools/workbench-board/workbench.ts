/**
 * Reads the workbench for the board: one item file by its id, and the PM's
 * site files. Seats write the workbench, so every folder below the root is
 * opened through an anchored descriptor that never follows a symlink, and only
 * real directories and regular files are read. The server never writes here.
 */
import fs from 'fs';

import { AnchoredDir } from '../../src/anchored-dir.js';

/** An item file found under one project: its bytes, or why it could not be read. */
export type Found = { project: string; bytes: Buffer } | { project: string; fault: string };

function openItems(projects: AnchoredDir, project: string): AnchoredDir | null {
  const dir = projects.openDir(project);
  if (!dir) return null;
  try {
    return dir.openDir('items');
  } finally {
    dir.close();
  }
}

/** Every `projects/<project>/items/<id>.md`, read; the caller takes exactly one or refuses. */
export function findItem(workbench: string, id: string): Found[] {
  const projects = AnchoredDir.open(workbench, ['projects']);
  if (!projects) throw new Error(`no projects folder in the workbench at ${workbench}`);
  const found: Found[] = [];
  try {
    for (const project of projects.entries()) {
      let items: AnchoredDir | null;
      try {
        items = openItems(projects, project);
      } catch {
        // A project, or its items folder, that is a link or a file holds no item the board reads.
        continue;
      }
      if (!items) continue;
      try {
        found.push({ project, bytes: items.readFile(`${id}.md`) });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          found.push({ project, fault: 'it is a link, or not a regular file' });
        }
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
  if (!dir) throw new Error('no such folder');
  try {
    const fd = dir.openReadFd(segments[segments.length - 1]);
    try {
      const { size } = fs.fstatSync(fd);
      if (size > SITE_CAP) throw new Error(`over ${SITE_CAP} bytes`);
      const bytes = Buffer.alloc(size);
      fs.readSync(fd, bytes, 0, size, 0);
      return bytes;
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    dir.close();
  }
}
