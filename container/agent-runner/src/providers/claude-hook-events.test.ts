/** The seat watch never cuts these names from a log line. Needs the whole checkout: the list is the host's. */
import { expect, it } from 'bun:test';

import { HOOK_EVENTS } from '@anthropic-ai/claude-agent-sdk';

import { CLAUDE_HOOK_EVENTS } from '../../../../src/provider-contracts/claude-hook-events.js';

it("the host's list of hook events is the SDK's", () => {
  expect([...CLAUDE_HOOK_EVENTS].sort()).toEqual([...HOOK_EVENTS].sort());
});
