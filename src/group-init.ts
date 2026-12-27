import fs from 'fs';
import path from 'path';

import { DATA_DIR, DEFAULT_AGENT_PROVIDER, GROUPS_DIR } from './config.js';
import { ensureContainerConfig, getContainerConfig } from './db/container-configs.js';
import { stageGroupPersona } from './group-persona.js';
import { log } from './log.js';
import { prepareClaudeMemorySettings } from './migrate-claude-memory-settings.js';
import { getProviderHostContract } from './provider-contracts/registry.js';
import { initializeProviderGroupSurfaces } from './provider-contracts/realize.js';
import { providerProvidesAgentSurfaces } from './providers/provider-container-registry.js';
import { resolveProviderName } from './providers/provider-name.js';
import { withSeatWatch } from './seat-watch.js';
import type { AgentGroup } from './types.js';

/**
 * Initialize the on-disk filesystem state for an agent group. Idempotent:
 * re-running on a healthy, already-initialized group changes nothing. A Claude
 * settings file that is not a JSON object in a regular file, or is over 1 MB, is
 * moved aside on every call (provider-contracts/realize.ts).
 *
 * Called once per group lifetime at creation, or defensively from
 * `buildMounts()` for groups that pre-date this code path.
 *
 * Source code and skills are shared RO mounts — not copied per-group.
 * Skill symlinks are synced at spawn time by container-runner.ts.
 *
 * The provider project document is regenerated on every spawn. Initial
 * standing instructions are staged once in the provider-neutral prepend file.
 */
export async function initGroupFilesystem(
  group: AgentGroup,
  opts?: { instructions?: string; provider?: string | null },
): Promise<void> {
  // `opts.provider` absent means "caller has no provider opinion" — for a
  // brand-new group that resolves to the instance default, so the scaffold and
  // the stamped config row both match it. A caller that knows the provider
  // (subagent → parent's, spawn → resolved, setup → operator's pick) passes it
  // explicitly — including `claude` — which pins the group and skips the
  // default. ensureContainerConfig is INSERT OR IGNORE, so this only stamps a
  // genuinely new group; existing rows are never touched.
  const providerHint = (opts?.provider ?? DEFAULT_AGENT_PROVIDER).toLowerCase();
  // A group that exists already is on the provider in its row, whatever this call was given.
  const row = await getContainerConfig(group.id);
  const provider = row ? resolveProviderName(null, row.provider) : providerHint;
  await withSeatWatch(group, provider, () => scaffold(group, providerHint, opts?.instructions));
}

async function scaffold(group: AgentGroup, providerHint: string, instructions: string | undefined): Promise<void> {
  const initialized: string[] = [];

  // Default agent surfaces apply unless the provider declares (at registration)
  // that it provides its own.
  const contract = getProviderHostContract(providerHint);
  const defaultSurfaces = !contract && !providerProvidesAgentSurfaces(providerHint);

  // 1. groups/<folder>/ — group memory + working dir
  const groupDir = path.resolve(GROUPS_DIR, group.folder);
  if (!fs.existsSync(groupDir)) {
    fs.mkdirSync(groupDir, { recursive: true });
    initialized.push('groupDir');
  }

  // plugins/ always exists (even for plugin-less groups) so the read-only
  // plugins mount in container-runner.ts is unconditional.
  const pluginsDir = path.join(groupDir, 'plugins');
  if (!fs.existsSync(pluginsDir)) {
    fs.mkdirSync(pluginsDir, { recursive: true });
    initialized.push('plugins/');
  }

  if (instructions && stageGroupPersona(groupDir, instructions)) {
    initialized.push('instructions.prepend.md');
  }

  // Ensure container_configs row exists in the DB. Idempotent — no-op if
  // the row already exists (e.g. created by backfill or group creation). On a
  // fresh row, stamp the resolved provider hint so a new group is created on
  // the instance default (or the caller's explicit pick).
  await ensureContainerConfig(group.id, providerHint);
  initialized.push('container_configs');

  // 2. data/v2-sessions/<id>/.claude-shared/ — Claude state + per-group skills
  if (contract) {
    initialized.push(...initializeProviderGroupSurfaces(providerHint, contract, group.id, groupDir));
  } else if (defaultSurfaces) {
    const claudeDir = path.join(DATA_DIR, 'v2-sessions', group.id, '.claude-shared');
    if (!fs.existsSync(claudeDir)) {
      fs.mkdirSync(claudeDir, { recursive: true });
      initialized.push('.claude-shared');
    }

    const settings = prepareClaudeMemorySettings(claudeDir);
    if (settings === 'created') initialized.push('settings.json');
    else if (settings === 'reconciled') initialized.push('settings.json (reconciled Claude settings)');

    // Skills directory — created empty here; symlinks are synced at spawn
    // time by container-runner.ts based on container.json skills selection.
    const skillsDst = path.join(claudeDir, 'skills');
    if (!fs.existsSync(skillsDst)) {
      fs.mkdirSync(skillsDst, { recursive: true });
      initialized.push('skills/');
    }
  }

  if (initialized.length > 0) {
    log.info('Initialized group filesystem', {
      group: group.name,
      folder: group.folder,
      id: group.id,
      steps: initialized,
    });
  }
}
