import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { expect, it } from 'vitest';

const hook = (command: string) =>
  spawnSync(process.execPath, [path.join(__dirname, 'block-agents-list.mjs')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
  });

it.each([
  'onecli agents list',
  'onecli agents list --max 0',
  'cd ~/nanoclaw && onecli agents list --max 0',
  "wsl.exe -d nanoclaw -u claw -- bash -lc 'onecli agents list --max 0'",
])('refuses %s and names the lookup', (command) => {
  const r = hook(command);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('sh .claude/skills/add-onecli/scripts/list-agents.sh');
});

it('lets another onecli command through', () => {
  expect(hook('onecli agents grants list --id oc-sales').status).toBe(0);
});
