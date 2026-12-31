/**
 * Nothing in the board opens the host's command socket or runs `ncl`: a file
 * imports the names below and no others. The blind spot: a file allowed `http`
 * can still open a socket on disk with it, and this test does not see that.
 */
import fs from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

/** What any of the board's files may import, besides the other files of this folder. */
const ANY_FILE = ['fs', 'path', 'crypto', 'yaml', '../../src/anchored-dir.js', '../../src/attachment-safety.js'];
const ONE_FILE: Record<string, string[]> = {
  'server.ts': ['http'],
  'particle-life.ts': ['http'],
  'main.ts': ['child_process'],
};

/** The modules `text` loads that `file` may not. A type import loads nothing. */
function notAllowed(file: string, text: string): string[] {
  const code = text.replace(/^import type [^;]*;/gm, '');
  return [...code.matchAll(/from\s*['"]([^'"]+)['"]|import\(?\s*['"`]([^'"`]+)['"`]/g)]
    .map(([, from, called]) => (from ?? called).replace(/^node:/, ''))
    .filter((name) => !name.startsWith('./') && ![...ANY_FILE, ...(ONE_FILE[file] ?? [])].includes(name));
}

it("the board's files import only what they are allowed, so none reaches the host's command socket", () => {
  const files = fs
    .readdirSync(import.meta.dirname)
    .filter((name) => /\.[jt]s$/.test(name) && !name.endsWith('.test.ts') && name !== 'harness.ts');
  expect(files).toEqual(expect.arrayContaining(['server.ts', 'plant-taps.js']));
  for (const file of files) {
    expect(notAllowed(file, fs.readFileSync(path.join(import.meta.dirname, file), 'utf8')), file).toEqual([]);
  }
});

it('a planted import is seen', () => {
  expect(notAllowed('running.ts', 'import http from "node:http";')).toEqual(['http']);
  expect(notAllowed('server.ts', "import {\n  connect,\n} from 'net';")).toEqual(['net']);
  expect(notAllowed('server.ts', 'await import(\n  `node:child_process`\n);')).toEqual(['child_process']);
  expect(notAllowed('main.ts', "import '../../src/cli/socket-client.js';")).toEqual(['../../src/cli/socket-client.js']);
  expect(notAllowed('main.ts', 'import "net";')).toEqual(['net']);
  expect(notAllowed('move.ts', "import type http from 'node:http';")).toEqual([]);
});
