/**
 * export-particle-life.sh against a real repository: what it exports, that
 * `current` moves only to a whole export, and what it refuses.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root: string;
let repo: string;
let exports: string;
let script: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    encoding: 'utf8',
  }).trim();

function commit(page: string): string {
  fs.writeFileSync(path.join(repo, 'index.html'), page);
  git('add', '.');
  git('commit', '-q', '-m', page);
  return git('rev-parse', 'HEAD');
}

const run = (...args: string[]) => spawnSync('bash', [script, ...args], { encoding: 'utf8' });
const current = (name: string) => fs.readFileSync(path.join(exports, 'current', name), 'utf8');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'particle-life-export-'));
  repo = path.join(root, 'repo');
  exports = path.join(root, 'exports');
  fs.mkdirSync(repo);
  fs.mkdirSync(exports);
  git('init', '-q', '-b', 'main');
  script = path.join(root, 'export-particle-life.sh');
  fs.copyFileSync(path.join(import.meta.dirname, 'export-particle-life.sh'), script);
  fs.writeFileSync(
    path.join(root, '.env'),
    `BOARD_PARTICLE_LIFE_REPO=${repo}\nBOARD_PARTICLE_LIFE_EXPORTS=${exports}\n`,
  );
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('export-particle-life.sh', () => {
  it('exports the commit `live` names, not the newest one, with its id and no .git', () => {
    const live = commit('one');
    git('update-ref', 'refs/heads/live', live);
    commit('two');
    expect(run()).toMatchObject({ status: 0, stderr: '' });
    expect(current('commit')).toBe(`${live}\n`);
    expect(current('files/index.html')).toBe('one');
    expect(fs.readdirSync(path.join(exports, 'current', 'files'))).toEqual(['index.html']);
  });

  it('goes back to an older commit by its id, and leaves the export before it as it was', () => {
    const old = commit('one');
    git('update-ref', 'refs/heads/live', commit('two'));
    run();
    const before = fs.realpathSync(path.join(exports, 'current'));
    expect(run(old).status).toBe(0);
    expect(current('commit')).toBe(`${old}\n`);
    expect(current('files/index.html')).toBe('one');
    expect(fs.readFileSync(path.join(before, 'files', 'index.html'), 'utf8')).toBe('two');
  });

  it('fails and leaves `current` alone with no such commit, or a tree that holds a .git', () => {
    const live = commit('one');
    git('update-ref', 'refs/heads/live', live);
    run();
    const blob = git('rev-parse', 'HEAD:index.html');
    const tree = execFileSync('git', ['-C', repo, 'mktree'], { input: `100644 blob ${blob}\t.git\n` });
    const planted = git('commit-tree', '-m', 'planted', tree.toString().trim());
    for (const wanted of ['0'.repeat(40), planted]) {
      expect(run(wanted).status, wanted).not.toBe(0);
      expect(current('commit')).toBe(`${live}\n`);
    }
  });
});
