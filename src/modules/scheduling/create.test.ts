import { spawnSync } from 'node:child_process';

import { expect, it } from 'vitest';

// The host's schedule check, alone in a process with a 256 MB heap: running out
// of memory kills the process, so it cannot be caught in this one.
const CHECK = `
  const { validateRecurrence } = await import('./src/modules/scheduling/create.ts');
  const crafted = '*,'.repeat(Number(process.argv[1])) + '* * * * * *';
  const start = performance.now();
  let refusal = null;
  try { validateRecurrence(crafted); } catch (err) { refusal = err.message; }
  console.log(JSON.stringify({ refusal, fast: performance.now() - start < 500 }));
`;

it.each([
  ["the advisory's own example", 800_000],
  ['the longest that fits one 128 KB command argument', 65_530],
])(
  'refuses a repeated wildcard list quickly, in little memory (GHSA-r9w7-75q6-r884): %s',
  (_size, repeats) => {
    const child = spawnSync(
      process.execPath,
      ['--max-old-space-size=256', '--import', 'tsx', '--input-type=module', '-e', CHECK, String(repeats)],
      { encoding: 'utf8', timeout: 15_000 },
    );
    expect(child).toMatchObject({ status: 0, signal: null });
    expect(JSON.parse(child.stdout)).toEqual({
      refusal: 'invalid --recurrence: Invalid cron expression, too long, expected at most 1024 characters',
      fast: true,
    });
  },
  30_000,
);
