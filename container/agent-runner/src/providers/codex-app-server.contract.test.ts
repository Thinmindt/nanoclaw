// The requests the runner sends to Codex's app-server, checked against the JSON Schema the
// pinned Codex generates for its own protocol. A method Codex drops, or a field it renames,
// removes or retypes, fails here with its path, before an image ships it.
//
// Codex's schema lets unknown keys through, and Codex ignores them, so a renamed field would
// go quietly dead. The check refuses them.
//
// To move the pin: bump @openai/codex (add-codex SKILL.md, container/cli-tools.json and the
// skill-pins mirror), rebuild the image, then replace the folder under codex-app-server-schema/
// with one named for the new version, holding the new ClientRequest.json. Make the folder
// first: Docker would create a missing one owned by root, which the image's user cannot write.
//   mkdir -p out
//   docker run --rm --network none --user "$(id -u):$(id -g)" -v "$PWD/out:/out" \
//     --entrypoint codex <agent image> app-server generate-json-schema --experimental -o /out
// codex-cli-tools.test.ts checks that the folder is named for the pinned version, and the smoke
// test that the pinned Codex generates exactly this file.
//
// ajv is not a declared dependency of the runner: it comes with @modelcontextprotocol/sdk.

import fs from 'fs';
import path from 'path';

import Ajv from 'ajv';
import { describe, expect, it } from 'bun:test';

import {
  type AppServer,
  initializeCodexAppServer,
  interruptCodexTurn,
  startCodexTurn,
  startOrResumeCodexThread,
  steerCodexTurn,
} from './codex-app-server.js';

const SCHEMA_ROOT = path.join(import.meta.dir, 'codex-app-server-schema');
const [version] = fs.readdirSync(SCHEMA_ROOT);
const clientRequest = JSON.parse(fs.readFileSync(path.join(SCHEMA_ROOT, version, 'ClientRequest.json'), 'utf8')) as {
  definitions: Record<string, unknown>;
  oneOf: Array<{ properties: { method: { enum: string[] } } }>;
};

function refuseUnknownKeys(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(refuseUnknownKeys);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, refuseUnknownKeys(value)]),
  );
  if ('properties' in out) out.additionalProperties = false;
  return out;
}

// Codex's `format`s are Rust number widths (int64, uint), which ajv does not know; the contract is
// about names and types, so formats are not checked.
const ajv = new Ajv({ allErrors: true, validateFormats: false });

function violations(request: { method: string; [key: string]: unknown }): string[] {
  const variant = clientRequest.oneOf.find((v) => v.properties.method.enum.includes(request.method));
  if (!variant) return [`Codex ${version} has no method ${request.method}`];
  const validate = ajv.compile(refuseUnknownKeys({ ...variant, definitions: clientRequest.definitions }) as object);
  if (validate(request)) return [];
  return validate.errors!.map((e) => `${e.instancePath || '/'} ${e.message} ${JSON.stringify(e.params)}`);
}

/** A stand-in app-server that records each request as written to Codex's stdin and answers it. */
function recordingServer(): { server: AppServer; requests: Array<{ method: string }> } {
  const requests: Array<{ id: number; method: string }> = [];
  const server = {
    process: {
      stdin: {
        write: (line: string) => {
          const message = JSON.parse(line) as { id?: number; method: string };
          if (message.id === undefined) return;
          requests.push(message as { id: number; method: string });
          server.pending
            .get(message.id)
            ?.resolve({ id: message.id, result: { thread: { id: 'thread-1' }, turn: { id: 'turn-1' } } });
        },
      },
    },
    pending: new Map(),
  } as unknown as AppServer;
  return { server, requests };
}

const THREAD = {
  model: 'gpt-6.3-astra',
  personality: 'friendly',
  cwd: '/workspace/agent',
  baseInstructions: 'base',
  developerInstructions: 'developer',
};

describe(`Codex app-server requests against the ${version} schema`, () => {
  it('fails on a method Codex does not have', () => {
    expect(violations({ method: 'thread/begin' })).toEqual([`Codex ${version} has no method thread/begin`]);
  });

  it('fails on a key Codex does not have', () => {
    expect(violations({ id: 1, method: 'thread/start', params: { persistExtendedHistory: false } })).toEqual([
      '/params must NOT have additional properties {"additionalProperty":"persistExtendedHistory"}',
    ]);
  });

  it('initialize', async () => {
    const { server, requests } = recordingServer();
    await initializeCodexAppServer(server);
    expect(requests.map(violations)).toEqual([[]]);
  });

  it('thread/start', async () => {
    const { server, requests } = recordingServer();
    await startOrResumeCodexThread(server, undefined, THREAD);
    expect(requests[0].method).toBe('thread/start');
    expect(requests.map(violations)).toEqual([[]]);
  });

  it('thread/resume', async () => {
    const { server, requests } = recordingServer();
    await startOrResumeCodexThread(server, 'thread-1', THREAD);
    expect(requests[0].method).toBe('thread/resume');
    expect(requests.map(violations)).toEqual([[]]);
  });

  it('turn/start', async () => {
    const { server, requests } = recordingServer();
    await startCodexTurn(server, {
      threadId: 'thread-1',
      inputText: 'hello',
      model: 'gpt-6.3-astra',
      effort: 'medium',
      cwd: '/workspace/agent',
    });
    expect(requests.map(violations)).toEqual([[]]);
  });

  it('turn/steer', async () => {
    const { server, requests } = recordingServer();
    await steerCodexTurn(server, 'thread-1', 'turn-1', 'more');
    expect(requests.map(violations)).toEqual([[]]);
  });

  it('turn/interrupt', async () => {
    const { server, requests } = recordingServer();
    await interruptCodexTurn(server, 'thread-1', 'turn-1');
    expect(requests.map(violations)).toEqual([[]]);
  });
});
