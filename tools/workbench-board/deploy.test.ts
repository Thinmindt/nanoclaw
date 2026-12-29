/**
 * deploy.sh, with systemctl, journalctl and sleep stubbed: it passes only when
 * the restarted board logs main's commit.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startLine } from './server.js';

let bin: string;
let script: string;
let main: string;
beforeAll(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'board-deploy-'));
  // A one-commit repository with a main branch, laid out as the checkout is, holding a copy of the script.
  const repo = path.join(bin, 'repo');
  script = path.join(repo, 'tools', 'workbench-board', 'deploy.sh');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, 'deploy.sh'), script);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  main = git('rev-parse', 'main');
  fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // The journal: an earlier start that already ran main, then $LOGGED since the restart. Only --since hides the first.
  fs.writeFileSync(
    path.join(bin, 'journalctl'),
    '#!/bin/sh\ncase " $* " in *" --since "*) ;; *) printf "%s\\n" "$EARLIER" ;; esac\nprintf "%s\\n" "$LOGGED"\n',
    { mode: 0o755 },
  );
});
afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

function deploy(logged: string) {
  return spawnSync('bash', [script], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      LOGGED: logged,
      EARLIER: startLine(8792, 'h:1', main),
    },
    encoding: 'utf8',
  });
}

describe('deploy.sh', () => {
  it("passes when the restarted board logs main's commit, whatever Particle Life's line says after it", () => {
    for (const after of ['', `\nparticle-life: listening on 127.0.0.1:8793 for h:2, export ${'0'.repeat(40)}`]) {
      expect(deploy(startLine(8792, 'h:1', main) + after).status).toBe(0);
    }
  });

  it('fails when it logs another commit, or none', () => {
    for (const logged of [startLine(8792, 'h:1', '0'.repeat(40)), '']) {
      const result = deploy(logged);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`main is ${main}`);
    }
  });
});
