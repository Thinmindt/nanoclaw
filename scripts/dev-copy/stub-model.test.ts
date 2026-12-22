/** The stub model's rules: each newest user turn and the reply it gets. */
import { describe, expect, it } from 'vitest';

import { decide } from './stub-model.mjs';

const turn = (text: string) => ({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] });

describe('stub model', () => {
  it.each([
    ['<message from="term">dev-copy ping a1</message>', { text: '<message to="term">dev-copy pong a1</message>' }],
    [
      '<message from="term">dev-copy ask beta a1</message>',
      { text: '<message to="beta">dev-copy question a1 reply=term</message>' },
    ],
    [
      '<message from="alpha">dev-copy question a1 reply=term</message>',
      { text: '<message to="alpha">dev-copy answer a1 reply=term</message>' },
    ],
    [
      '<message from="beta">dev-copy answer a1 reply=term</message>',
      { text: '<message to="term">dev-copy relayed a1</message>' },
    ],
    [
      '<task>dev-copy task a1 to=term</task>',
      { tool: { name: 'mcp__nanoclaw__send_message', input: { to: 'term', text: 'dev-copy task fired a1' } } },
    ],
    ['anything else', { text: '<internal>no rule matched</internal>' }],
  ])('%s', (text, reply) => {
    expect(decide(turn(text))).toEqual(reply);
  });

  it('reads the sender from the newest message tag, not from instructions that quote from=', () => {
    const text = 'Every inbound tag carries a from="<name>" attribute.\n<message id="2" from="term" sender="cli">dev-copy ping a1</message>';
    expect(decide(turn(text))).toEqual({ text: '<message to="term">dev-copy pong a1</message>' });
  });

  it('ends the turn once a tool has answered', () => {
    const body = { messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'Message sent' }] }] };
    expect(decide(body)).toEqual({ text: '<internal>sent</internal>' });
  });
});
