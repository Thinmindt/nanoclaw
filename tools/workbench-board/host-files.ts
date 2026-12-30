/**
 * The two files the board shares with the host: the list of what is running,
 * which the host writes and the board only reads, and the stop requests, which
 * the board appends in `board/` under the exports folder and the host reads.
 */
import path from 'path';

import { AnchoredDir } from '../../src/anchored-dir.js';

import type { HostList, StopRequest } from './running.js';
import { readSiteFile } from './workbench.js';

/** The host's list; or null, and why, when the file is missing, a link, too big or not a list. */
export function readHostList(file: string): { list: HostList | null; error?: string } {
  try {
    const list = JSON.parse(readSiteFile(path.dirname(file), [path.basename(file)]).toString('utf8'));
    if (!Array.isArray(list?.running)) throw new Error('it holds no list');
    return { list };
  } catch (err) {
    return { list: null, error: `${file}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Adds one request to the file that the host's RUNNING_STOP_REQUESTS names. */
export function appendStopRequest(exportsDir: string, request: StopRequest): void {
  const root = AnchoredDir.open(exportsDir, []);
  if (!root) throw new Error(`no exports folder at ${exportsDir}`);
  let board: AnchoredDir;
  try {
    board = root.openDir('board', true)!;
  } finally {
    root.close();
  }
  try {
    board.appendFile('stop-requests.jsonl', `${JSON.stringify(request)}\n`);
  } finally {
    board.close();
  }
}
