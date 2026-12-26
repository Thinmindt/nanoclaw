/**
 * Tests for how the MCP server answers a call it cannot run: a name it does not
 * have, and arguments of the wrong type. Calls go through a real client over the
 * in-memory transport, so what is asserted is what a provider receives.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';

import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import './core.js';
import './interactive.js';
import './self-mod.js';
import { createMcpServer } from './server.js';

let client: Client;
let server: ReturnType<typeof createMcpServer>;

beforeEach(async () => {
  initTestSessionDb();
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  server = createMcpServer();
  client = new Client({ name: 'fixture', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await server.close();
  closeSessionDb();
});

/** The one text block and error flag of a tool result. */
async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: result.isError ?? false, text: (result.content as { text: string }[])[0].text };
}

const QUESTION = { title: 'Pick', question: 'Which one?' };

describe('a tool name the server does not have', () => {
  it('is a JSON-RPC invalid-params error naming the tool, not a success', async () => {
    await expect(client.callTool({ name: 'no_such_tool', arguments: {} })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining('Unknown tool: no_such_tool'),
    });
  });
});

describe('arguments of the wrong type', () => {
  it.each([
    ['a field', 'send_message', { to: 5, text: 'hi' }, 'data/to must be string'],
    ['a list item', 'ask_user_question', { ...QUESTION, options: ['Yes', 5] }, 'data/options/1 must be string'],
    ['a null list item', 'install_packages', { apt: ['curl', null] }, 'data/apt/1 must be string'],
    [
      'a field inside a list item',
      'ask_user_question',
      { ...QUESTION, options: [{ label: 5 }] },
      'data/options/0/label must be string',
    ],
    ['an item of a card', 'send_card', { card: { children: ['Hello', 5] } }, 'data/card/children/1 must be string'],
    [
      'a link of a card',
      'send_card',
      { card: { actions: [{ label: 'Open', url: 5 }] } },
      'data/card/actions/0/url must be string',
    ],
  ])('%s: refused with an error result that names it', async (_what, name, args, problem) => {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`Invalid arguments for ${name}: `);
    expect(result.text).toContain(problem);
    expect(getUndeliveredMessages()).toEqual([]);
  });
});

describe('what the type check leaves to the tools', () => {
  it.each([[{ text: 'hi' }], [{ to: null, text: 'hi' }]])(
    'send_message without a destination, as %j, still gets the list of destinations',
    async (args) => {
      expect(await call('send_message', args)).toEqual({
        isError: true,
        text: 'Error: to is required. Options: (none)',
      });
    },
  );

  it('send_card still sends every kind of child, and drops the links it cannot use', async () => {
    const children = ['Hello', { text: 'there' }, { type: 'Divider' }];
    const good = { label: 'Docs', url: 'https://example.com' };
    const result = await call('send_card', {
      card: { title: 'Docs', children, actions: [{ label: 'Open', url: null }, { label: 'Open', url: '#' }, good] },
      fallbackText: null,
    });
    expect(result).toEqual({ isError: false, text: expect.stringContaining('2 invalid action(s) were dropped') });
    expect(getUndeliveredMessages().map((m) => JSON.parse(m.content).card)).toEqual([
      { title: 'Docs', children, actions: [good] },
    ]);
  });
});
