import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defineConfig } from 'vitest/config';

// One temp root per run, so two suites running at once (two worktrees) never share a folder.
// Tests write under process.env.TEST_TMP; TMPDIR points os.tmpdir() there too, so every mkdtemp
// lands in it. The prefix is short because tests put Unix sockets under os.tmpdir() (macOS: 104 bytes).
// Removed when vitest exits, which also covers Ctrl-C in a terminal and a run that matches no file,
// where vitest skips its global teardown. A signal to the main process alone, or any signal after a
// watch-mode config reload, still leaves the root: vitest then exits without 'exit' or before its
// workers stop. A config reload also makes a second root inside the first, which the first one's
// removal may take before the second's own hook runs: hence force.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nct-'));
process.env.TEST_TMP = root;
process.env.TMPDIR = root;
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));

export default defineConfig({
  test: {
    setupFiles: ['src/test-setup.ts'],
    // container/agent-runner tests run under Bun (they depend on bun:sqlite).
    // See container/agent-runner/package.json "test" script.
    // container/*.test.ts: top-level only — container/agent-runner tests run
    // under Bun (they depend on bun:sqlite) and must not be picked up here.
    include: [
      'src/**/*.test.ts',
      'setup/**/*.test.ts',
      'scripts/**/*.test.ts',
      'container/*.test.ts',
      // Tools beside the host, each with its own tsconfig (tools/<name>/tsconfig.json).
      'tools/**/*.test.ts',
      // A gateway skill's own scripts, tested where they live. NOT its
      // `payload/` — those files import as if already installed under `src/`,
      // so they only resolve once the skill has been applied, and the skill
      // runs them itself as its `nc:run effect:test` step.
      '.claude/skills/*/scripts/**/*.test.ts',
    ],
  },
});
