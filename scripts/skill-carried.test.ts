/**
 * The skill check. The decisions run on plain values; the git half runs on a small fork of a small
 * upstream, built here, so nothing depends on this repository's own history.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { check, differingKeys, judge, judgeForm, judgeList, LIST, parseList, remake } from './skill-carried.js';

const SCRIPT = path.resolve(import.meta.dirname, 'skill-carried.ts');
const TSX_LOADER = path.resolve(import.meta.dirname, '../node_modules/tsx/dist/loader.mjs');

describe('the decision table', () => {
  it.each([
    ['needs no skill', 'docs/a.md', 5, undefined, null],
    ['carried in full', 'src/a.ts', 0, undefined, null],
    ['carried in full, still listed', 'src/a.ts', 0, 5, 'take it off'],
    ['listed, same count', 'src/a.ts', 5, 5, null],
    ['listed, lower count', 'src/a.ts', 4, 5, 'write the lower number'],
    ['listed, higher count', 'src/a.ts', 6, 5, 'more than the 5'],
    ['anything else', 'src/a.ts', 5, undefined, 'no skill carries it'],
  ])('%s', (_row, file, uncarried, listed, verdict) => {
    const problem = judge(file, uncarried, listed);
    if (verdict === null) expect(problem).toBeNull();
    else expect(problem).toContain(verdict);
  });

  it.each([
    ['.github/workflows/ci.yml', true],
    ['docs/deep/page.md', true],
    ['README.md', true],
    ['CONTRIBUTING.md', true],
    ['CLAUDE.md', true],
    ['pnpm-lock.yaml', true],
    ['container/CLAUDE.md', false],
    ['tools/board/README.md', false],
    ['CLAUDE.md.orig', false],
    ['pnpm-lock.yaml.orig', false],
  ])('%s needs no skill: %s', (file, exempt) => {
    expect(judge(file, 1, undefined) === null).toBe(exempt);
  });
});

describe('package files, by key', () => {
  it('counts a new script and a new package, not a changed version', () => {
    const before = {
      version: '1.0.0',
      packageManager: 'pnpm@1.0.0',
      scripts: { test: 'a' },
      dependencies: { chat: '1.0.0' },
      devDependencies: { lint: '1.0.0' },
    };
    const count = (ours: object) => differingKeys('package.json', JSON.stringify(before), JSON.stringify(ours));
    const bumped = { dependencies: { chat: '^2.0.0' }, devDependencies: { lint: '2.0.0' } };
    expect(count({ ...before, version: '2.0.0', packageManager: 'pnpm@2.0.0', ...bumped })).toBe(0);
    expect(count({ ...before, dependencies: { chat: '1.0.0', extra: '1.0.0' } })).toBe(1);
    expect(count({ ...before, dependencies: {} })).toBe(1);
    for (const other of ['npm:other@1.0.0', 'someone/chat'])
      expect(count({ ...before, dependencies: { chat: other } })).toBe(1);
    expect(count({ ...before, scripts: { test: 'b', version: 'c' } })).toBe(2);
    expect(differingKeys('package.json', '{"scripts":{"version":"a"}}', '{"scripts":{"version":"b"}}')).toBe(1);
  });

  it('knows a CLI tool by its name, not its place in the array', () => {
    const count = (ours: object[]) =>
      differingKeys('container/cli-tools.json', JSON.stringify([{ name: 'one', version: '1' }]), JSON.stringify(ours));
    expect(count([{ name: 'one', version: '2' }])).toBe(0);
    expect(
      count([
        { name: 'two', version: '1' },
        { name: 'one', version: '1' },
      ]),
    ).toBe(2);
    const built = (onlyBuilt: boolean) => JSON.stringify([{ name: 'version-manager', onlyBuilt }]);
    expect(differingKeys('container/cli-tools.json', built(false), built(true))).toBe(1);
  });
});

describe('the list only shrinks', () => {
  const list = (...lines: string[]) => parseList(lines.join('\n'));
  const base = list('# a comment', 'yes 2027-01-01 src/a.ts 9 an old yes', '5 src/a.ts', '3 src/b.ts', '7 src/same.ts');

  it('takes a lower count and a dropped path, and refuses a new path or a higher count', () => {
    expect(judgeList(base, list('4 src/a.ts', '7 src/same.ts'), null).problems).toEqual([]);
    const grown = judgeList(base, list('9 src/a.ts', '3 src/b.ts', '1 src/c.ts'), null).problems;
    expect(grown).toEqual([
      expect.stringMatching(/Only the owner can allow that.*"yes <date> src\/a\.ts 9 <why>"/),
      expect.stringMatching(/Only the owner can allow that.*"yes <date> src\/c\.ts 1 <why>"/),
    ]);
  });

  it('takes a yes for that path and count, once', () => {
    const grown = ['9 src/a.ts', '3 src/b.ts'];
    expect(judgeList(base, list('yes 2027-02-01 src/a.ts 9', ...grown), null).problems).toEqual([]);
    for (const other of ['yes 2027-02-01 src/a.ts 8', 'yes 2027-01-01 src/a.ts 9 an old yes'])
      expect(judgeList(base, list(other, ...grown), null).problems).toHaveLength(1);
  });

  it('covers every path an upstream update moved with one yes, and prints them all', () => {
    const moves = ['4 src/a.ts', '1 src/c.ts', '7 src/same.ts'];
    const without = judgeList(base, list(...moves), 'abc1234');
    expect(without.moved).toEqual(['src/a.ts: 5 -> 4', 'src/b.ts: 3 -> 0', 'src/c.ts: 0 -> 1']);
    expect(without.problems).toHaveLength(3);
    const withYes = judgeList(base, list('yes 2027-02-01 upstream abc1234', ...moves), 'abc1234');
    expect(withYes).toEqual({ moved: without.moved, problems: [] });
  });

  it('refuses a line it cannot read, such as a yes with no date', () => {
    for (const line of ['yes src/a.ts 9', 'yes 2027-02-01 src/a.ts', 'not yes 2027-02-01 src/a.ts 9', '-5 src/a.ts'])
      expect(() => list(line)).toThrow('cannot read the line');
  });

  it('is remade with its comments and yes lines kept, without the paths that need no skill', () => {
    const counts = new Map([
      ['src/b.ts', 2],
      ['docs/a.md', 7],
      ['src/a.ts', 1],
    ]);
    expect(remake('# how to read it\nyes 2027-01-01 src/a.ts 1\n9 src/#gone.ts\n', counts)).toBe(
      '# how to read it\nyes 2027-01-01 src/a.ts 1\n1 src/a.ts\n2 src/b.ts\n',
    );
  });
});

describe('the pull request form', () => {
  const template = fs.readFileSync(path.join(__dirname, '../.github/PULL_REQUEST_TEMPLATE.md'), 'utf8');
  const fill = (box: string, answer: string) =>
    template.replace(new RegExp(`^- \\[ \\] ${box}:.*$`, 'm'), `- [x] ${box}: ${answer}`);
  const skills = new Set(['add-a', 'add-b']);

  it('takes the repository template once one box names a skill or a reason', () => {
    expect(judgeForm(fill('Skill', '`add-a`, add-b'), skills)).toBeNull();
    for (const reason of ['documentation', 'CI', 'Version bump, of upstream'])
      expect(judgeForm(fill('Not a skill', reason), skills)).toBeNull();
    // GitHub takes a capital X too, and a box quoted from another description is not this one's.
    expect(judgeForm(`${fill('Skill', 'add-a').replace('[x]', '[X]')}\n> - [x] Skill: add-b`, skills)).toBeNull();
  });

  it('refuses a missing part, an unfilled box, an unknown skill and another reason', () => {
    expect(judgeForm('## Summary\n', skills)).toContain('check one box');
    expect(judgeForm(template, skills)).toContain('check one box');
    expect(judgeForm(template.replaceAll('- [ ]', '- [x]'), skills)).toContain('check one box');
    expect(judgeForm(template.replace('- [ ] Skill:', '- [x] Skill:'), skills)).toContain('names no folder');
    expect(judgeForm(template.replace('- [ ] Not a skill:', '- [x] Not a skill:'), skills)).toContain(
      'needs its reason',
    );
    for (const reason of ['circuit breaker fix', 'a fix to CI'])
      expect(judgeForm(fill('Not a skill', reason), skills)).toContain('needs its reason');
  });
});

describe('a fork of a small upstream', () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: repo,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  const write = (files: Record<string, string | null>) => {
    for (const [file, text] of Object.entries(files)) {
      const at = path.join(repo, file);
      if (text === null) fs.rmSync(at);
      else {
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.writeFileSync(at, text);
      }
    }
  };
  const commit = (files: Record<string, string | null> = {}) => {
    write(files);
    git('add', '-A');
    git('commit', '-qm', 'x');
  };
  /** The working tree's edits as a patch, committed with it. */
  const commitWithPatch = (patch: string) => {
    git('add', '-A');
    commit({ [patch]: git('diff', '--cached') });
  };
  const problems = () => check(repo, 'main').problems;
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', TSX_LOADER, SCRIPT, ...args], {
      cwd: repo,
      encoding: 'utf8',
    });

  const line = (n: number) => `line ${n}\n`;
  const core = Array.from({ length: 30 }, (_, i) => line(i + 1)).join('');
  const recipe = (...skills: string[]) =>
    '## Fork-only skills, in apply order\n\n| # | Skill | Depends on |\n|---|---|---|\n' +
    skills.map((name, i) => `| ${i + 1} | \`${name}\` | none |\n`).join('') +
    '\n## Changes outside skill folders\n\n| Change | Paths |\n|---|---|\n| tests | `**/*.test.ts` |\n';
  const skill = (name: string) => ({
    [`.claude/skills/${name}/SKILL.md`]: '# A skill\n\n## Steps\n\nDo it.\n',
    [`.claude/skills/${name}/REMOVE.md`]: '# Remove\n',
  });

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-carried-test-'));
    git('init', '-qb', 'main');
    commit({
      'src/core.ts': core,
      'src/gone.ts': 'old\n',
      'src/gone.png': '\0\0\0',
      'src/order.ts': 'u\nr\nr\nr\nr\n',
      'run.sh': 'true\n',
      'package.json': '{"version":"1"}',
      '.claude/skills/theirs/SKILL.md': '# Theirs\n',
      '.claude/skills/theirs/tool.ts': 'tool\n',
    });
    git('update-ref', 'refs/remotes/upstream/main', 'HEAD');
    commit({ 'docs/fork-recipe.md': recipe('add-a', 'add-b'), ...skill('add-a'), ...skill('add-b') });
    git('checkout', '-qb', 'feature');
    commit({ [LIST]: '' });
  });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  const changeAllFourWays = (edited: string) => {
    write({ 'src/core.ts': edited, 'src/gone.ts': null });
    fs.chmodSync(path.join(repo, 'run.sh'), 0o755);
  };

  it('is red for an added, edited, deleted or mode-changed path no skill carries', () => {
    changeAllFourWays(core.replace(line(15), ''));
    fs.chmodSync(path.join(repo, 'src/core.ts'), 0o755);
    fs.chmodSync(path.join(repo, 'package.json'), 0o755);
    // Counts eight lines for src/order.ts, where CI's default counts two.
    git('config', 'diff.algorithm', 'patience');
    // The recipe's `**/*.test.ts` row carries nothing, an empty file is still a file, and a move is two changes.
    commit({
      'scratch/moved.ts': 'old\n',
      'src/gone.png': null,
      'scratch/binary': '\0\0',
      'scratch/new.test.ts': 'test\n',
      'scratch/empty': '',
      'src/order.ts': 'r\nr\nr\nr\nu\n',
    });
    expect(problems()).toEqual([
      'package.json: no skill carries it (1 lines)',
      'run.sh: no skill carries it (1 lines)',
      'scratch/binary: no skill carries it (2 lines)',
      'scratch/empty: no skill carries it (1 lines)',
      'scratch/moved.ts: no skill carries it (1 lines)',
      'scratch/new.test.ts: no skill carries it (1 lines)',
      'src/core.ts: no skill carries it (2 lines)',
      'src/gone.png: no skill carries it (3 lines)',
      'src/gone.ts: no skill carries it (1 lines)',
      'src/order.ts: no skill carries it (2 lines)',
    ]);
  });

  it('is green when skills carry every change, taken back out in the reverse of their order', () => {
    const at15 = (...added: string[]) => core.replace(line(15), line(15) + added.map((text) => `${text}\n`).join(''));
    write({ 'src/core.ts': at15('from b') });
    commitWithPatch('.claude/skills/add-b/edits/1.patch');
    // Made with b's line beside it, which is gone by the time this one is taken out.
    changeAllFourWays(at15('from a', 'from b'));
    commitWithPatch('.claude/skills/add-a/edits/core.patch');
    write({ 'src/core.ts': at15('from a, then b', 'from b, twice') });
    commitWithPatch('.claude/skills/add-b/edits/2.patch');
    commit({
      'src/new.ts': 'new\n',
      '.claude/skills/add-a/payload/new.ts': 'new\n',
      // Neither of these is a patch of a skill.
      '.claude/skills/add-a/edits/core.patch.orig': 'no patch\n',
      'docs/.claude/skills/add-a/edits/core.patch': 'no patch\n',
      'package.json': '{"version":"2"}',
    });
    const green = check(repo, 'main');
    expect(green.problems).toEqual([]);
    expect([...green.uncarried.keys()]).toEqual([
      LIST,
      'docs/.claude/skills/add-a/edits/core.patch',
      'docs/fork-recipe.md',
    ]);
    expect(Object.fromEntries(green.carried)).toEqual({ 'add-a': 4, 'add-b': 1 });

    // A copy is judged by its bytes and its name, and a file edited further is no longer carried in full.
    commit({
      'src/new.ts': 'newer\n',
      'src/renamed.ts': 'new\n',
      'src/core.ts': at15('from a, then b', 'from b, twice', 'loose'),
    });
    const red = check(repo, 'main');
    expect(red.problems).toEqual([
      'src/core.ts: no skill carries it (1 lines)',
      'src/new.ts: no skill carries it (1 lines)',
      'src/renamed.ts: no skill carries it (1 lines)',
    ]);
    expect(Object.fromEntries(red.carried)).toEqual({ 'add-a': 2 });
  });

  it('is red for a patch that does not reverse, and for one whose skill has no place in the order', () => {
    write({ 'src/core.ts': core.replace(line(15), 'changed\n') });
    commitWithPatch('.claude/skills/theirs/edits/core.patch');
    commit({
      '.claude/skills/add-a/edits/gone.patch': git('diff', 'HEAD~1', 'HEAD', '--', 'src/core.ts').replace(
        '+changed',
        '+never there',
      ),
    });
    expect(problems()).toEqual([
      expect.stringMatching(/add-a\/edits\/gone\.patch: does not reverse: error: .*src\/core\.ts.*apply$/s),
      expect.stringContaining('theirs/edits/core.patch: its skill has no row'),
      expect.stringContaining('theirs/edits/core.patch: no skill carries it'),
      'src/core.ts: no skill carries it (2 lines)',
    ]);
  });

  it("takes a copy from one of upstream's skills, but no file the fork put inside one as its own carrier", () => {
    commit({ 'src/tool.ts': 'tool\n' });
    expect(problems()).toEqual([]);
    commit({ '.claude/skills/theirs/extra.ts': 'extra\n' });
    expect(problems()).toEqual(['.claude/skills/theirs/extra.ts: no skill carries it (1 lines)']);
    commit({ '.claude/skills/add-a/extra.ts': 'extra\n' });
    expect(problems()).toEqual([]);
  });

  it("is red when a fork skill loses its steps, its REMOVE.md or its recipe row, and not for upstream's", () => {
    commit({
      '.claude/skills/add-a/SKILL.md': '# A skill\n\n### Steps\n\n## Steps to take back\n',
      '.claude/skills/bare/notes.md': 'notes\n',
      '.claude/skills/add-a/REMOVE.md': null,
      'docs/fork-recipe.md': recipe('add-b'),
    });
    expect(problems()).toEqual([
      '.claude/skills/add-a: SKILL.md has no "## Steps"',
      '.claude/skills/add-a: no REMOVE.md',
      '.claude/skills/add-a: no row in docs/fork-recipe.md',
      '.claude/skills/bare: SKILL.md has no "## Steps"',
      '.claude/skills/bare: no REMOVE.md',
      '.claude/skills/bare: no row in docs/fork-recipe.md',
    ]);
  });

  it('is red for a listed path that no longer differs, and for a path the branch adds to the list', () => {
    git('checkout', '-q', 'main');
    commit({ [LIST]: '1 src/core.ts\n' });
    git('checkout', '-qB', 'feature');
    commit({ 'src/new.ts': 'new\n', [LIST]: '1 src/core.ts\n1 src/new.ts\n' });
    expect(problems()).toEqual([
      'src/core.ts: nothing uncarried is left: take it off the list',
      expect.stringContaining('src/new.ts: the list goes from 0 to 1'),
    ]);
  });

  it('compares a branch with the main it was cut from, not with what main took off the list since', () => {
    git('checkout', '-q', 'main');
    commit({ 'src/new.ts': 'new\n', [LIST]: '1 src/new.ts\n' });
    git('checkout', '-qB', 'feature');
    git('checkout', '-q', 'main');
    commit({ 'src/new.ts': null, [LIST]: '' });
    git('checkout', '-q', 'feature');
    expect(problems()).toEqual([]);
  });

  it('leaves the staged work and the temp folder as they were', () => {
    write({ 'src/staged.ts': 'staged\n' });
    git('add', 'src/staged.ts');
    const temp = path.join(repo, '.git', 'temp');
    fs.mkdirSync(temp);
    vi.stubEnv('TMPDIR', temp);
    expect(problems()).toEqual([]);
    vi.unstubAllEnvs();
    expect(git('diff', '--cached', '--name-only')).toBe('src/staged.ts\n');
    expect(fs.readdirSync(temp)).toEqual([]);
  });

  it('prints what each skill carries and what is left, and exits non-zero on a red', () => {
    commit({
      'src/new.ts': 'new\n',
      '.claude/skills/add-a/new.ts': 'new\n',
      'src/listed.ts': 'listed\n',
      [LIST]: '1 src/listed.ts\n',
      'form.md': '## Summary\n',
    });
    git('update-ref', 'refs/remotes/origin/main', 'main');
    const red = run('--form', 'form.md');
    expect(red.stdout).toContain('  add-a carries 1 paths\n  1 paths left on .github/skill-debt.txt\n');
    expect(red.stderr).toMatch(/^red: form\.md: no skill carries it.*\nred: pull request description: check one box/);
    expect(red.stderr).toContain('docs/fork-recipe.md, "The skill check"');
    expect(red.status).toBe(1);
    commit({ 'form.md': null });
    expect(run().status).toBe(0);
  });

  it('is red for a pull request body whose form is not filled in', () => {
    expect(check(repo, 'main', '').problems).toEqual([
      expect.stringContaining('pull request description: check one box'),
    ]);
  });

  it('judges a branch that brings in a newer upstream commit against the remade list, with one yes', () => {
    git('checkout', '-q', 'main');
    commit({ 'src/core.ts': core.replace(line(15), 'ours\n'), [LIST]: '2 src/core.ts\n' });
    git('checkout', '-q', '--detach', 'upstream/main');
    commit({ 'src/core.ts': core.replace(line(25), 'theirs\n').replace(line(5), '') });
    git('update-ref', 'refs/remotes/upstream/main', 'HEAD');
    git('checkout', '-qB', 'feature', 'main');
    git('merge', '-q', '--no-edit', 'upstream/main');
    commit({
      'src/core.ts': core.replace(line(15), 'ours\nand more\n').replace(line(25), 'theirs\n').replace(line(5), ''),
    });
    expect(run('--base', 'main', '--write').status).toBe(0);
    commit();
    const red = run('--base', 'main');
    expect(red.stdout).toContain('moved: src/core.ts: 2 -> 3\n');
    const upstream = git('rev-parse', 'upstream/main').trim();
    expect(red.stderr).toMatch(new RegExp(`Only the owner can allow that.*"yes <date> upstream ${upstream}"`));
    commit({ [LIST]: `yes 2027-02-01 upstream ${upstream}\n3 src/core.ts\n` });
    expect(problems()).toEqual([]);
  });
});
