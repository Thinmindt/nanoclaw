/**
 * Fails when this fork differs from upstream in a way no skill carries, so a feature cannot land as
 * a bare core edit. What counts as carried, and what to do about a red, is in docs/fork-recipe.md,
 * "The skill check".
 *
 *   pnpm exec tsx scripts/skill-carried.ts                 judge HEAD against origin/main
 *   pnpm exec tsx scripts/skill-carried.ts --write         remake the list from HEAD
 *     --base <ref>     what the branch merges into, when not origin/main
 *     --form <file>    also judge a pull request body
 *
 * It judges commits, not uncommitted work, and needs full history and upstream/main fetched. Only --write
 * reads the working tree: the comments and yes lines of the list it remakes.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const LIST = '.github/skill-debt.txt';
const RECIPE = 'docs/fork-recipe.md';
const UPSTREAM = 'upstream/main';
const SKILLS = '.claude/skills/';

// ── Decisions: plain values in, a verdict out ──

const NEEDS_NO_SKILL = /^(\.github\/|docs\/|(README|CONTRIBUTING|CLAUDE)\.md$|pnpm-lock\.yaml$)/;

/**
 * In these two files a changed version needs no skill, so they are counted by key, not by line. A value with
 * a colon or a slash (`npm:other@1`, `github:a/b`) names another package, not another version.
 */
const VERSION_KEYS: Record<string, RegExp> = {
  'package.json': /^(version|packageManager|\w*[dD]ependencies\/)/,
  'container/cli-tools.json': /version$/,
};

/** The decision table for one path. Null is green; `uncarried` 0 means carried in full. */
export function judge(file: string, uncarried: number, listed: number | undefined): string | null {
  if (NEEDS_NO_SKILL.test(file)) return null;
  if (uncarried === listed) return null;
  if (uncarried === 0) return listed === undefined ? null : 'nothing uncarried is left: take it off the list';
  if (listed === undefined) return `no skill carries it (${uncarried} lines)`;
  return uncarried < listed
    ? `${uncarried} uncarried lines, the list says ${listed}: write the lower number`
    : `${uncarried} uncarried lines, more than the ${listed} on the list`;
}

function leaves(value: unknown, prefix = ''): Map<string, unknown> {
  if (typeof value !== 'object') return new Map([[prefix, value]]);
  // cli-tools.json is an array of named entries; the name identifies one, its position does not.
  return new Map(
    Object.entries(value as object).flatMap(([key, child]) => [
      ...leaves(child, [prefix, child.name ?? key].filter(Boolean).join('/')),
    ]),
  );
}

/** How many JSON keys differ, leaving out a version that is only changed. */
export function differingKeys(file: string, upstream: string, ours: string): number {
  const [before, after] = [leaves(JSON.parse(upstream)), leaves(JSON.parse(ours))];
  const onlyVersion = (key: string) =>
    before.has(key) && after.has(key) && VERSION_KEYS[file].test(key) && !/[:/]/.test(String(after.get(key)));
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    (key) => before.get(key) !== after.get(key) && !onlyVersion(key),
  ).length;
}

interface DebtList {
  entries: Map<string, number>;
  yes: string[];
}

export function parseList(text: string): DebtList {
  const list: DebtList = { entries: new Map(), yes: [] };
  for (const line of text.split('\n')) {
    const entry = /^(\d+) (.+)/.exec(line);
    if (entry) list.entries.set(entry[2], Number(entry[1]));
    else if (/^yes \d{4}-\d{2}-\d{2} \S+ \S+/.test(line)) list.yes.push(line);
    else if (line && !line.startsWith('#')) throw new Error(`${LIST}: cannot read the line "${line}"`);
  }
  return list;
}

const askOwner = (yes: string) =>
  `Only the owner can allow that: ask, then write down their answer as "yes <date> ${yes}"`;

/**
 * The list only shrinks: what this branch adds to it needs a yes line the base does not have.
 * `update` is the newer upstream commit the branch brings in, if it does.
 */
export function judgeList(base: DebtList, head: DebtList, update: string | null) {
  const yes = head.yes.filter((line) => !base.yes.includes(line)).map((line) => line.split(' ').slice(2, 4).join(' '));
  const moved = [...new Set([...base.entries.keys(), ...head.entries.keys()])]
    .map((file) => ({ file, from: base.entries.get(file) ?? 0, to: head.entries.get(file) ?? 0 }))
    .filter(({ from, to }) => from !== to);
  if (!update) {
    const grown = moved.filter(({ file, from, to }) => to > from && !yes.includes(`${file} ${to}`));
    return {
      moved: [],
      problems: grown.map(
        ({ file, from, to }) => `${file}: the list goes from ${from} to ${to}. ${askOwner(`${file} ${to} <why>`)}`,
      ),
    };
  }
  return {
    moved: moved.map(({ file, from, to }) => `${file}: ${from} -> ${to}`),
    problems: yes.includes(`upstream ${update}`)
      ? []
      : moved.map(({ file }) => `${file}: moved by the upstream update. ${askOwner(`upstream ${update}`)}`),
  };
}

/** The "Skill delivery" part of a pull request body: one box checked, naming a skill or a reason. */
export function judgeForm(body: string, skills: Set<string>): string | null {
  const checked = [...body.matchAll(/^- \[[xX]\] (Skill|Not a skill):(.*)/gm)];
  if (checked.length !== 1) return 'check one box under "Skill delivery": "Skill: <name>" or "Not a skill: <reason>"';
  const [, box, rest] = checked[0];
  const answer = rest.replaceAll('`', '').trim();
  if (box === 'Skill') {
    const unknown = answer.split(/,\s*/).filter((name) => !skills.has(name));
    return unknown.length ? `"Skill:" names no folder in ${SKILLS}: "${unknown.join(', ')}"` : null;
  }
  return /^(documentation|CI|version bump)\b/i.test(answer)
    ? null
    : '"Not a skill:" needs its reason: documentation, CI or version bump';
}

// ── Git: what differs, and what the skills take back ──

const skillOf = (file: string) => (file.startsWith(SKILLS) ? file.slice(SKILLS.length).split('/')[0] : undefined);
const skillsIn = (files: Map<string, string>) =>
  new Set([...files.keys()].filter((file) => file.startsWith(SKILLS)).map((file) => file.split('/')[2]));
const add = (map: Map<string, Set<string>>, key: string, value: string) =>
  map.set(key, (map.get(key) ?? new Set()).add(value));

export function check(repo: string, baseRef: string, body?: string) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-carried-'));
  const git = (args: string[], input?: string) =>
    execFileSync('git', args, {
      cwd: repo,
      env: { ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index') },
      input,
      encoding: 'utf8',
    });
  const show = (ref: string, file: string) => git(['show', `${ref}:${file}`]);
  /** What a command run with -z printed, cut into its records. */
  const records = (output: string) => output.split('\0').filter(Boolean);
  /** Path to blob id. */
  const filesIn = (ref: string) =>
    new Map(
      records(git(['ls-tree', '-r', '-z', '--format=%(path)%x09%(objectname)', ref])).map(
        (line) => line.split('\t') as [string, string],
      ),
    );

  try {
    const upstream = git(['merge-base', 'HEAD', UPSTREAM]).trim();
    // Where the branch left the base, which may have moved on since.
    const base = git(['merge-base', 'HEAD', baseRef]).trim();
    const update = upstream === git(['merge-base', base, UPSTREAM]).trim() ? null : upstream;
    const ours = filesIn('HEAD');
    const skills = skillsIn(ours);
    const upstreamSkills = skillsIn(filesIn(upstream));
    // The fork-only skills in the recipe's table, in apply order.
    const recipe = [...show('HEAD', RECIPE).matchAll(/^\| \d+ \| `([^`]+)` \|/gm)].map((row) => row[1]);
    const problems: string[] = [];

    for (const name of skills) {
      if (upstreamSkills.has(name)) continue;
      const folder = `${SKILLS}${name}`;
      if (!ours.has(`${folder}/SKILL.md`) || !/^## Steps$/m.test(show('HEAD', `${folder}/SKILL.md`)))
        problems.push(`${folder}: SKILL.md has no "## Steps"`);
      if (!ours.has(`${folder}/REMOVE.md`)) problems.push(`${folder}: no REMOVE.md`);
      if (!recipe.includes(name)) problems.push(`${folder}: no row in ${RECIPE}`);
    }

    // Take the skills' patches back out of HEAD, the last applied first.
    git(['read-tree', 'HEAD']);
    const carriers = new Map<string, Set<string>>();
    const place = (patch: string) => recipe.indexOf(skillOf(patch)!);
    const patches = [...ours.keys()]
      .filter((file) => /^\.claude\/skills\/[^/]+\/edits\/[^/]+\.patch$/.test(file))
      .sort((a, b) => place(b) - place(a) || (a < b ? 1 : -1));
    for (const patch of patches) {
      if (place(patch) < 0) {
        problems.push(`${patch}: its skill has no row in ${RECIPE}, so the patch has no place in the order`);
        continue;
      }
      const text = show('HEAD', patch);
      try {
        git(['apply', '--cached', '-R', '-C0'], text);
        for (const line of records(git(['apply', '--numstat', '-z'], text)))
          add(carriers, line.split('\t')[2], skillOf(patch)!);
      } catch (err) {
        problems.push(`${patch}: does not reverse: ${(err as { stderr: string }).stderr.trim()}`);
      }
    }

    // What still differs from upstream, less the new files a skill's folder holds.
    const copies = new Map<string, Set<string>>();
    for (const [file, blob] of ours) {
      const skill = skillOf(file);
      if (skill) add(copies, `${blob} ${path.basename(file)}`, skill);
    }
    const diff = (...format: string[]) =>
      records(git(['diff', '--cached', '--no-renames', '--diff-algorithm=myers', '-z', ...format, upstream]));
    const lines = new Map(
      diff('--numstat')
        .map((line) => line.split('\t'))
        .filter(([added]) => added !== '-')
        .map(([added, deleted, file]) => [file, Number(added) + Number(deleted)]),
    );
    const uncarried = new Map<string, number>();
    const raw = diff('--raw', '--no-abbrev');
    for (let i = 0; i < raw.length; i += 2) {
      const [oldMode, newMode, oldBlob, blob, status] = raw[i].slice(1).split(' ');
      const file = raw[i + 1];
      const skill = skillOf(file);
      if (skill && !upstreamSkills.has(skill)) continue;
      if (status === 'A') {
        // A file the fork put inside one of upstream's skills cannot carry itself.
        const holders = [...(copies.get(`${blob} ${path.basename(file)}`) ?? [])].filter(
          (name) => !skill || !upstreamSkills.has(name),
        );
        for (const name of holders) add(carriers, file, name);
        if (holders.length) continue;
      }
      // Git counts no lines in a binary file, so its bytes stand for them.
      const bytes = () => Number(git(['cat-file', '-s', status === 'D' ? oldBlob : blob]));
      const modeChanged = Number(!['A', 'D'].includes(status) && oldMode !== newMode);
      const count =
        file in VERSION_KEYS
          ? differingKeys(file, show(upstream, file), show('', file)) + modeChanged
          : // An empty file has no lines to count, and is still a change.
            Math.max(1, (lines.get(file) ?? bytes()) + modeChanged);
      if (count) uncarried.set(file, count);
    }

    const list = parseList(show('HEAD', LIST));
    for (const file of new Set([...uncarried.keys(), ...list.entries.keys()])) {
      const problem = judge(file, uncarried.get(file) ?? 0, list.entries.get(file));
      if (problem) problems.push(`${file}: ${problem}`);
    }
    // The pull request that adds the list has nothing to compare it with.
    const { moved, problems: grown } = filesIn(base).has(LIST)
      ? judgeList(parseList(show(base, LIST)), list, update)
      : { moved: [], problems: [] };
    problems.push(...grown);

    const form = body === undefined ? null : judgeForm(body, skills);
    if (form) problems.push(`pull request description: ${form}. Edit it, then re-run this job.`);

    const carried = new Map<string, number>();
    for (const [file, names] of carriers)
      if (!uncarried.has(file)) for (const name of names) carried.set(name, (carried.get(name) ?? 0) + 1);
    return { upstream, uncarried, listed: list.entries.size, moved, carried, problems };
  } finally {
    fs.rmSync(scratch, { recursive: true });
  }
}

/** The list remade: its comments and yes lines as they were, then every uncarried path. */
export function remake(text: string, uncarried: Map<string, number>): string {
  const kept = text.split('\n').filter((line) => /^(#|yes )/.test(line));
  const entries = [...uncarried].filter(([file]) => !NEEDS_NO_SKILL.test(file)).sort(([a], [b]) => (a < b ? -1 : 1));
  return [...kept, ...entries.map(([file, count]) => `${count} ${file}`), ''].join('\n');
}

function main(): void {
  const { values } = parseArgs({
    options: {
      base: { type: 'string', default: 'origin/main' },
      form: { type: 'string' },
      write: { type: 'boolean' },
    },
  });
  const body = values.form === undefined ? undefined : fs.readFileSync(values.form, 'utf8');
  const result = check(process.cwd(), values.base, body);
  if (values.write) {
    fs.writeFileSync(LIST, remake(fs.readFileSync(LIST, 'utf8'), result.uncarried));
    console.log(`Wrote ${LIST} from HEAD. Commit it, then run the check.`);
    return;
  }
  console.log(`Against upstream ${result.upstream}`);
  for (const [skill, count] of result.carried) console.log(`  ${skill} carries ${count} paths`);
  console.log(`  ${result.listed} paths left on ${LIST}`);
  for (const line of result.moved) console.log(`moved: ${line}`);
  for (const problem of result.problems) console.error(`red: ${problem}`);
  if (result.problems.length) {
    console.error(`What each red means and what to do: ${RECIPE}, "The skill check"`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
