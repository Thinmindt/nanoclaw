/**
 * Where a move is recorded: `board/` under the exports folder, a folder no
 * seat can write (the PM reads it through a read-only mount). The copy of the
 * item file goes into `board/confirmed/` first, then the line is appended to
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
  const board = AnchoredDir.open(exportsDir, ['board'], true)!;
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
        // A copy left by a move whose line failed is replaced by the next move that takes its number.
        confirmed.replaceFile(`${line.n}-${line.item}.md`, bytes);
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
