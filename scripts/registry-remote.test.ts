import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runSkill } from '../setup/lib/skill-driver.js';
import { RegistryRemoteError, resolveRegistryRemote } from './registry-remote.js';
import { fullyApplied } from './skill-apply.js';

const REPO = path.resolve(import.meta.dirname, '..');
let sandbox: string;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-remote-'));
  // Fixture commits ignore the operator's git config, and setup makes no commit of its own.
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_AUTHOR_NAME', 'Test');
  vi.stubEnv('GIT_AUTHOR_EMAIL', 'test@example.invalid');
  vi.stubEnv('GIT_COMMITTER_NAME', 'Test');
  vi.stubEnv('GIT_COMMITTER_EMAIL', 'test@example.invalid');
  vi.stubEnv('NANOCLAW_SETUP_COMMIT', '0');
  vi.stubEnv('NANOCLAW_REGISTRY_REMOTE', '');
  vi.stubEnv('NANOCLAW_CHANNELS_REMOTE', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

/**
 * An install cloned from `origin`, with `upstream` and `third` added. Each
 * remote in `carriers` has a `channels` branch whose demo payload is the
 * remote's own name, so the copied file says which remote it came from.
 */
function install(carriers: string[]): string {
  const seed = path.join(sandbox, 'seed');
  fs.mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  write(seed, '.claude/skills/add-demo/SKILL.md', '```nc:copy from-branch:channels\nsrc/channels/demo.ts\n```\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'main');
  for (const name of ['origin', 'upstream', 'third']) {
    const bare = path.join(sandbox, name);
    git(sandbox, 'init', '-q', '--bare', '-b', 'main', bare);
    git(seed, 'push', '-q', bare, 'main');
    if (!carriers.includes(name)) continue;
    git(seed, 'checkout', '-q', '-b', name, 'main');
    write(seed, 'src/channels/demo.ts', `${name}\n`);
    git(seed, 'add', '.');
    git(seed, 'commit', '-qm', name);
    git(seed, 'push', '-q', bare, `${name}:channels`);
    git(seed, 'checkout', '-q', 'main');
  }
  const root = path.join(sandbox, 'install');
  git(sandbox, 'clone', '-q', path.join(sandbox, 'origin'), root);
  git(root, 'remote', 'add', 'upstream', path.join(sandbox, 'upstream'));
  git(root, 'remote', 'add', 'third', path.join(sandbox, 'third'));
  return root;
}

async function setupApply(root: string): Promise<string> {
  const result = await runSkill(path.join(root, '.claude/skills/add-demo'), {
    projectRoot: root,
    exec: (command) => execSync(command, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    onEvent: () => {},
  });
  expect(fullyApplied(result), JSON.stringify(result, null, 2)).toBe(true);
  return fs.readFileSync(path.join(root, 'src/channels/demo.ts'), 'utf8').trim();
}

describe('the registry remote on the setup path', () => {
  it('copies from the remote .env names, though origin and upstream carry the branch too', async () => {
    const root = install(['origin', 'upstream', 'third']);
    write(root, '.env', 'NANOCLAW_REGISTRY_REMOTE=third\n');

    expect(await setupApply(root)).toBe('third');
    // The command line migrate-slack-agents falls back to answers the same.
    const cli = execFileSync(
      path.join(REPO, 'node_modules/.bin/tsx'),
      [path.join(REPO, 'scripts/registry-remote.ts')],
      {
        cwd: root,
        encoding: 'utf8',
      },
    );
    expect(cli.trim()).toBe('third');
  });

  it('copies from the remote the process environment names, over .env', async () => {
    const root = install(['origin', 'upstream', 'third']);
    write(root, '.env', 'NANOCLAW_REGISTRY_REMOTE=upstream\n');
    vi.stubEnv('NANOCLAW_CHANNELS_REMOTE', 'third');

    expect(await setupApply(root)).toBe('third');
  });
});

describe('resolveRegistryRemote', () => {
  /** `git remote` lists `remotes`; a probe answers only for a remote in `carriers`. */
  function fakeGit(remotes: string[], carriers: string[]): (command: string) => string {
    return (command) => {
      if (command === 'git remote') return remotes.join('\n');
      const remote = /^git ls-remote --heads (\S+) channels$/.exec(command)?.[1];
      return remote && carriers.includes(remote) ? 'abc123\trefs/heads/channels\n' : '';
    };
  }

  it('reads NANOCLAW_REGISTRY_REMOTE from the process environment over .env', () => {
    write(sandbox, '.env', 'NANOCLAW_REGISTRY_REMOTE=third\n');
    vi.stubEnv('NANOCLAW_REGISTRY_REMOTE', 'upstream');

    expect(resolveRegistryRemote(sandbox, 'channels', fakeGit(['origin', 'upstream', 'third'], ['upstream']))).toBe(
      'upstream',
    );
  });

  it('refuses a setting that names no remote, or a remote without the branch', () => {
    const exec = fakeGit(['origin', 'upstream'], ['origin']);
    write(sandbox, '.env', 'NANOCLAW_REGISTRY_REMOTE=fourth\n');
    expect(() => resolveRegistryRemote(sandbox, 'channels', exec)).toThrow('Registry remote fourth does not exist');
    write(sandbox, '.env', 'NANOCLAW_REGISTRY_REMOTE=upstream\n');
    expect(() => resolveRegistryRemote(sandbox, 'channels', exec)).toThrow(
      'Registry remote upstream has no channels branch',
    );
  });

  it('stops on a probe that fails, naming it and its error, rather than reading it as no branch', () => {
    const git = fakeGit(['origin', 'upstream'], ['origin', 'upstream']);
    const exec = (command: string) => {
      if (command === 'git ls-remote --heads origin channels') throw new Error('Could not resolve host: github.com');
      return git(command);
    };
    const failed = 'git ls-remote --heads origin channels failed: Could not resolve host: github.com';

    // An unreachable origin does not hand the copy to upstream.
    expect(() => resolveRegistryRemote(sandbox, 'channels', exec)).toThrow(failed);
    // A named remote that cannot be reached is not reported as lacking the branch,
    // and the way out is the setting, which the process environment outranks.
    write(sandbox, '.env', 'NANOCLAW_REGISTRY_REMOTE=origin\n');
    expect(() => resolveRegistryRemote(sandbox, 'channels', exec)).toThrow(failed);
    expect(() => resolveRegistryRemote(sandbox, 'channels', exec)).toThrow(
      'or change the setting that named origin: NANOCLAW_REGISTRY_REMOTE or NANOCLAW_CHANNELS_REMOTE in the ' +
        'process environment, which outrank NANOCLAW_REGISTRY_REMOTE in .env.',
    );
  });

  it('names the git error and the way out when an unreachable remote stops the walk', () => {
    const root = install(['upstream']);
    git(root, 'remote', 'add', 'backup', path.join(sandbox, 'missing'));

    // origin lacks the branch, and backup, probed before upstream, cannot be read.
    expect(() => resolveRegistryRemote(root, 'channels')).toThrow(
      /git ls-remote --heads backup channels failed: [\s\S]*fatal:[\s\S]*name the remote that carries channels in NANOCLAW_REGISTRY_REMOTE/,
    );
    // Named, the carrier is the only remote probed.
    write(root, '.env', 'NANOCLAW_REGISTRY_REMOTE=upstream\n');
    expect(resolveRegistryRemote(root, 'channels')).toBe('upstream');
  });

  it('names the probes it ran and the fix when no remote carries the branch', () => {
    const resolve = () => resolveRegistryRemote(sandbox, 'channels', fakeGit(['upstream', 'origin'], []));

    expect(resolve).toThrow(RegistryRemoteError);
    expect(resolve).toThrow(
      'No remote carries the channels branch (ran: git remote; git ls-remote --heads origin channels; ' +
        'git ls-remote --heads upstream channels). Add a remote that carries channels, under any name.',
    );
  });
});
