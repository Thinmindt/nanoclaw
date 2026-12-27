import { DEFAULT_PROJECT_DOC } from '../project-doc-compose.js';
import { CLAUDE_DEFAULT_SETTINGS, claudeSettingsTransformer } from '../migrate-claude-memory-settings.js';

import { registerProviderFileTransformer } from './file-transformers.js';
import {
  PROVIDER_HOST_CONTRACT_SEAM_VERSION,
  registerProviderHostContract,
  type ProviderHostContract,
} from './registry.js';

export const CLAUDE_COMPATIBLE_HOST_SURFACES = {
  projectDocument: {
    fileName: DEFAULT_PROJECT_DOC.fileName,
    maxBytes: DEFAULT_PROJECT_DOC.maxBytes,
    containerPath: '/workspace/agent/CLAUDE.md',
    mountClass: 'group-state',
  },
  stateVolumes: [
    {
      id: 'claude-home',
      directory: '.claude-shared',
      containerPath: '/home/node/.claude',
      scope: 'group',
      mode: 'rw',
      mountClass: 'group-state',
    },
  ],
  skillBackings: [
    {
      id: 'claude-skills',
      location: { kind: 'state-volume', volumeId: 'claude-home', subdirectory: '' },
      skillsSubdirectory: 'skills',
      conflictDiagnostics: 'warn',
      templateCopies: 'in-place',
    },
  ],
  // The skills directory is already visible through the claude-home volume at
  // /home/node/.claude/skills, so no separate view mount is declared.
  skillViews: [],
  files: [
    {
      id: 'claude-settings',
      volumeId: 'claude-home',
      relativePath: 'settings.json',
      prepare: {
        operation: 'create-if-missing',
        when: 'group-init',
        content: CLAUDE_DEFAULT_SETTINGS,
      },
      reconcile: { transformer: 'claude-settings' },
    },
  ],
  // The group folder is the session's working directory, so the CLI reads
  // these as project and local settings.
  projectSettingsFiles: ['.claude/settings.json', '.claude/settings.local.json'],
} satisfies Pick<
  ProviderHostContract,
  'projectDocument' | 'stateVolumes' | 'skillBackings' | 'skillViews' | 'files' | 'projectSettingsFiles'
>;

// The payload owns its transformer: core names no provider's implementation.
registerProviderFileTransformer('claude-settings', claudeSettingsTransformer);

/** The folders the CLI loads code and prompts from, in the home volume and in a project's `.claude`. */
const EXTENSION_FOLDERS = ['skills', 'agents', 'commands', 'plugins'];

registerProviderHostContract('claude', {
  modelEndpoints: { api: 'https://api.anthropic.com' },
  modelDomains: ['anthropic.com'],
  seamVersion: PROVIDER_HOST_CONTRACT_SEAM_VERSION,
  ...CLAUDE_COMPATIBLE_HOST_SURFACES,
  watched: {
    volumeId: 'claude-home',
    // remote-settings.json is the CLI's cache of server-managed settings.
    volumePaths: ['settings.json', 'remote-settings.json', ...EXTENSION_FOLDERS],
    // The marketplace catalogue and a usage queue, rewritten at a start. The runner's claude.smoke.test.ts
    // fails when a CLI writes others.
    cliOwnFiles: ['plugins/plugin-directory-cache-', 'plugins/store/cc-plugin-agents-md_builtin-'],
    groupPaths: [
      ...CLAUDE_COMPATIBLE_HOST_SURFACES.projectSettingsFiles,
      ...EXTENSION_FOLDERS.map((folder) => `.claude/${folder}`),
      '.mcp.json',
    ],
  },
  // The SDK runs a command under its aliases too, so each alias is listed
  // with its command: /usage and /stats are /cost, /reset and /new are the
  // SDK's own /clear, /checkup is /doctor, /settings is /config, /rc is
  // /remote-control. /model is admin-only: the SDK would switch the session's
  // model with no record (assumed, untried).
  commands: {
    nativeAdmin: ['/compact', '/context', '/cost', '/usage', '/stats', '/files', '/reset', '/new', '/model'],
    nativeFiltered: [
      '/start',
      '/help',
      '/login',
      '/logout',
      '/doctor',
      '/checkup',
      '/config',
      '/settings',
      '/remote-control',
      '/rc',
    ],
  },
  // `fast` maps onto the SDK's fast serving tier; `standard` lets a group
  // explicitly override an install-wide NANOCLAW_FAST_MODE=true.
  inference: { speedTiers: ['standard', 'fast'] },
});
