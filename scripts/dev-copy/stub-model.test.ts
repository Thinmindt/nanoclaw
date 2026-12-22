/** The stub model's rules: each newest user turn and the reply it gets; and the server around them. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { allocateFreePort } from '../../src/test-utils/free-port.js';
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
    const text =
      'Every inbound tag carries a from="<name>" attribute.\n<message id="2" from="term" sender="cli">dev-copy ping a1</message>';
    expect(decide(turn(text))).toEqual({ text: '<message to="term">dev-copy pong a1</message>' });
  });

  // Seen when an agent reached the stub without the gateway: the turn came as one string, the
  // stub could not read it, and the check took the 500s for "no answer".
  it('reads a user turn whose content is one string', () => {
    const body = { messages: [{ role: 'user', content: '<message from="term">dev-copy ping a1</message>' }] };
    expect(decide(body)).toEqual({ text: '<message to="term">dev-copy pong a1</message>' });
  });

  it('records a request it cannot read, answers 500 and keeps serving', async () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-copy-stub-')), 'requests.jsonl');
    const port = await allocateFreePort('127.0.0.1');
    const stub = spawn(process.execPath, [
      fileURLToPath(new URL('stub-model.mjs', import.meta.url)),
      String(port),
      log,
    ]);
    try {
      for (let tries = 0; !(await connects(port)); tries++) {
        if (tries === 50) throw new Error('the stub never listened');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const post = (body: unknown) =>
        fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: JSON.stringify(body) });

      expect((await post({})).status).toBe(500);
      expect((await post(turn('<message from="term">dev-copy ping a1</message>'))).status).toBe(200);
      const [first] = fs.readFileSync(log, 'utf8').split('\n');
      expect(JSON.parse(first)).toMatchObject({ path: '/v1/messages', error: expect.any(String) });
    } finally {
      stub.kill();
    }
  });
});

function connects(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => resolve(socket.end() !== undefined));
    socket.on('error', () => resolve(false));
  });
}
