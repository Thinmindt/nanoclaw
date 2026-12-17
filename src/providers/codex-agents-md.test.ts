import fs from 'fs';
import { describe, expect, it } from 'vitest';

import { CODEX_PROJECT_DOC_MAX_BYTES } from './codex-agents-md.js';

// The container writes the cap into Codex's config.toml. If the two numbers
// differ, Codex truncates a doc the host thought fit, or the host drops
// sections Codex would have loaded.
describe('Codex project-doc cap', () => {
  it('matches the cap the container writes into config.toml', () => {
    const source = fs.readFileSync(
      new URL('../../container/agent-runner/src/providers/codex-app-server.ts', import.meta.url),
      'utf-8',
    );
    const match = source.match(/^const CODEX_PROJECT_DOC_MAX_BYTES = ([\d_]+(?:\s*\*\s*[\d_]+)*);$/m);
    expect(match, 'CODEX_PROJECT_DOC_MAX_BYTES not found in codex-app-server.ts').not.toBeNull();
    const containerCap = match![1]
      .split('*')
      .reduce((product, factor) => product * Number(factor.replace(/_/g, '').trim()), 1);
    expect(containerCap).toBe(CODEX_PROJECT_DOC_MAX_BYTES);
  });
});
