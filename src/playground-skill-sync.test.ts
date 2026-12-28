/**
 * The add-playground skill's resources are the canonical copies; src/ and container/playground/ hold
 * the applied result. Fail as soon as the two drift apart.
 */
import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

const SKILL = path.join('.claude', 'skills', 'add-playground', 'resources');
const PAIRS: [string, string][] = [
  ['playground-tool.ts', 'src/playground-tool.ts'],
  ['playground-tool.test.ts', 'src/playground-tool.test.ts'],
  ['playground-skill-sync.test.ts', 'src/playground-skill-sync.test.ts'],
  ['playground.ts', 'src/cli/resources/playground.ts'],
  ['playground-group-scope.test.ts', 'src/cli/resources/playground-group-scope.test.ts'],
  ['restart-warning.ts', 'src/restart-warning.ts'],
  ['restart-warning.test.ts', 'src/restart-warning.test.ts'],
  ['restart.ts', 'src/cli/resources/restart.ts'],
  ['restart.test.ts', 'src/cli/resources/restart.test.ts'],
  ['running.ts', 'src/cli/resources/running.ts'],
  ['running.test.ts', 'src/cli/resources/running.test.ts'],
  ['Dockerfile', 'container/playground/Dockerfile'],
  ['Dockerfile.gpu', 'container/playground/Dockerfile.gpu'],
  ['requirements-gpu.txt', 'container/playground/requirements-gpu.txt'],
  ['flux2-klein.py', 'container/playground/flux2-klein.py'],
  ['flux2-klein-4b.files', 'container/playground/flux2-klein-4b.files'],
  ['playground-gpu-hold.ts', 'scripts/playground-gpu-hold.ts'],
  ['runner.mjs', 'container/playground/runner.mjs'],
  ['playground-runner.test.ts', 'container/playground-runner.test.ts'],
  ['playground-flux2-klein.test.ts', 'container/playground-flux2-klein.test.ts'],
];

describe('add-playground skill copies', () => {
  it.each(PAIRS)('resources/%s matches %s', (resource, applied) => {
    const canonical = path.join(SKILL, resource);
    expect(fs.existsSync(canonical), `missing ${canonical}`).toBe(true);
    expect(fs.readFileSync(applied, 'utf-8')).toBe(fs.readFileSync(canonical, 'utf-8'));
  });
});
