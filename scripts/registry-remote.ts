/**
 * Which git remote carries a registry branch (`channels`) that skills copy
 * their payloads from. Every path that copies from it calls this one rule: the
 * skill engine's default (scripts/skill-apply.ts, which setup's skill driver
 * and provider installer use), the refresh (scripts/update-skills.ts) and
 * setup's Slack bootstrap (setup/channels/slack-auto.ts).
 *
 *   1. NANOCLAW_REGISTRY_REMOTE in the process environment (its older name
 *      NANOCLAW_CHANNELS_REMOTE still works there), else in the root's .env.
 *      The remote it names must exist and carry the branch.
 *   2. Else the first remote that carries the branch, origin first.
 *   3. Else a RegistryRemoteError that names the probes it ran and the fix.
 *
 * A probe that fails (offline, auth, a dead URL) stops it with a
 * RegistryRemoteError naming that probe: it is never read as "no branch",
 * which would hand the copy to the next remote.
 *
 * /update-nanoclaw refreshes skills with upstream's controller, in a staging
 * worktree that has no .env (scripts/update/transaction.ts), so there only the
 * process environment counts.
 *
 * Run it to print the `channels` remote: `pnpm exec tsx scripts/registry-remote.ts`.
 */
import { execSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The .env reader the update controller uses: an update extracts only scripts/, so not src/env.ts.
import { envValue } from './update/channel.js';

export class RegistryRemoteError extends Error {
  override name = 'RegistryRemoteError';
}

export function resolveRegistryRemote(
  root: string,
  branch: string,
  exec: (command: string) => string = (command) =>
    execSync(command, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString(),
): string {
  const remotes = exec('git remote')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const probe = (remote: string) => `git ls-remote --heads ${remote} ${branch}`;
  // ls-remote prints nothing for a missing branch, so a throw is a failed probe; `wayOut` fits the caller's path.
  const carries = (remote: string, wayOut: string): boolean => {
    try {
      return exec(probe(remote)).trim() !== '';
    } catch (err) {
      throw new RegistryRemoteError(
        `Could not check remote ${remote}: ${probe(remote)} failed: ${(err instanceof Error ? err.message : String(err)).trim()}\n` +
          `Retry if the outage is temporary, ${wayOut}`,
      );
    }
  };

  const setting =
    process.env.NANOCLAW_REGISTRY_REMOTE ||
    process.env.NANOCLAW_CHANNELS_REMOTE ||
    envValue(root, 'NANOCLAW_REGISTRY_REMOTE');
  if (setting) {
    // Checked against the list first, so a value from .env reaches no shell command unless it is a remote's name.
    if (!remotes.includes(setting)) throw new RegistryRemoteError(`Registry remote ${setting} does not exist`);
    const fix =
      `or change the setting that named ${setting}: NANOCLAW_REGISTRY_REMOTE or NANOCLAW_CHANNELS_REMOTE in the ` +
      `process environment, which outrank NANOCLAW_REGISTRY_REMOTE in .env.`;
    if (!carries(setting, fix)) throw new RegistryRemoteError(`Registry remote ${setting} has no ${branch} branch`);
    return setting;
  }

  const ordered = remotes.includes('origin') ? ['origin', ...remotes.filter((r) => r !== 'origin')] : remotes;
  const found = ordered.find((r) =>
    carries(
      r,
      `or, if ${r} is not where ${branch} comes from, name the remote that carries ${branch} in ` +
        `NANOCLAW_REGISTRY_REMOTE (then no other remote is probed), or remove ${r}.`,
    ),
  );
  if (found) return found;
  throw new RegistryRemoteError(
    `No remote carries the ${branch} branch (ran: ${['git remote', ...ordered.map(probe)].join('; ')}). ` +
      `Add a remote that carries ${branch}, under any name. Only if several do, name one in ` +
      `NANOCLAW_REGISTRY_REMOTE, in .env or the process environment (an update's stage reads only the environment).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.stdout.write(`${resolveRegistryRemote(process.cwd(), 'channels')}\n`);
}
