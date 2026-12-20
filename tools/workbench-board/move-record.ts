/**
 * Where a move is recorded: `board/` under the exports folder, a folder no
 * seat can write (the PM reads it through a read-only mount). The exports
 * folder must exist: a missing one refuses the move rather than recording it
 * where the PM never looks. The copy of the item file goes into
 * `board/confirmed/<n>.md` first, then the line is appended to
 * `board/moves.jsonl`, so no line exists without its copy. No name below the
 * exports folder is followed as a symlink.
 */
import fs from 'fs';

import { AnchoredDir } from '../../src/anchored-dir.js';

import type { MoveLine, Refusal } from './move.js';

export function recordMove(
  exportsDir: string,
  bytes: Buffer,
  decide: (moves: string) => { line: MoveLine } | { refusal: Refusal },
): { line: MoveLine } | { refusal: Refusal } {
  const root = AnchoredDir.open(exportsDir, []);
  if (!root) throw new Error(`no exports folder at ${exportsDir}`);
  let board: AnchoredDir;
  try {
    board = root.openDir('board', true)!;
  } finally {
    root.close();
  }
  try {
    // Creates the file on the first move; appends nothing.
    board.appendFile('moves.jsonl', '');
    const fd = board.openAppendFd('moves.jsonl');
    try {
      const { size } = fs.fstatSync(fd);
      const moves = Buffer.alloc(size);
      fs.readSync(fd, moves, 0, size, 0);
      const decision = decide(moves.toString('utf8'));
      if ('refusal' in decision) return decision;
      const { line } = decision;
      const confirmed = board.openDir('confirmed', true)!;
      try {
        // Named by number alone: a copy left by a move whose line failed is replaced by the next move.
        confirmed.replaceFile(`${line.n}.md`, bytes);
      } finally {
        confirmed.close();
      }
      try {
        fs.writeFileSync(fd, `${JSON.stringify(line)}\n`);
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
