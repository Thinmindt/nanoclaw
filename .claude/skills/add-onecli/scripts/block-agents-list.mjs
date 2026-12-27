// Claude Code PreToolUse hook: refuses `onecli agents list`, which prints every agent's gateway token
// into the session log. SKILL.md, "Provider credentials", has the settings entry.
// A backstop only: it reads the command's text, so it misses a list run from inside a script or spelled
// another way, and it also refuses a command that only mentions the words.
import { readFileSync } from 'node:fs';

const { tool_input } = JSON.parse(readFileSync(0, 'utf8'));
if (tool_input.command.includes('onecli agents list')) {
  console.error(
    "Refused: `onecli agents list` prints every agent's gateway token. For names, group ids and agent ids, run " +
      '`sh .claude/skills/add-onecli/scripts/list-agents.sh` instead, from the NanoClaw folder on the system ' +
      'that has `onecli` (through `wsl.exe` when that is WSL). ' +
      'To search files for these words, use the Grep tool.',
  );
  process.exit(2);
}
