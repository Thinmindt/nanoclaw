/**
 * Where a write is recorded: `board/` under the exports folder, a folder no
 * seat can write (the PM reads it through a read-only mount). The exports
 * folder must exist: a missing one refuses the write rather than recording it
 * where the PM never looks. A write that keeps a copy (a move keeps the item
 * file's) puts it in `board/<folder>/<n>.md` first, then its line is appended
 * to its own file in `board/`, so no line exists without its copy. No name
 * below the exports folder is followed as a symlink.
 */
import fs from 'fs';

import { AnchoredDir } from '../../src/anchored-dir.js';

import type { Refusal } from './move.js';

/**
 * Appends to `board/<file>` the line `decide` makes from what the file holds, or returns its refusal.
 * `before` goes ahead of the line, to end a last line that was cut short.
 */
export function recordLine<L extends { n: number }>(
  exportsDir: string,
  file: string,
  copy: { folder: string; bytes: Buffer } | null,
  decide: (lines: string) => { line: L; before?: string } | { refusal: Refusal },
): { line: L } | { refusal: Refusal } {
  const root = AnchoredDir.open(exportsDir, []);
  if (!root) throw new Error(`no exports folder at ${exportsDir}`);
  let board: AnchoredDir;
  try {
    board = root.openDir('board', true)!;
  } finally {
    root.close();
  }
  try {
    // Creates the file on the first write; appends nothing.
    board.appendFile(file, '');
    const fd = board.openAppendFd(file);
    try {
      const { size } = fs.fstatSync(fd);
      const lines = Buffer.alloc(size);
      fs.readSync(fd, lines, 0, size, 0);
      const decision = decide(lines.toString('utf8'));
      if ('refusal' in decision) return decision;
      const { line, before = '' } = decision;
      if (copy) {
        const copies = board.openDir(copy.folder, true)!;
        try {
          // Named by number alone: a copy left by a write whose line failed is replaced by the next one.
          copies.replaceFile(`${line.n}.md`, copy.bytes);
        } finally {
          copies.close();
        }
      }
      try {
        fs.writeFileSync(fd, `${before}${JSON.stringify(line)}\n`);
      } catch (err) {
        // Bytes that landed before the failure are taken back, so the file stays whole lines.
        fs.ftruncateSync(fd, size);
        throw err;
      }
      return decision;
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    board.close();
  }
}
