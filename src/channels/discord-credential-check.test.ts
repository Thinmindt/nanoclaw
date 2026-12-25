/**
 * The credential check at a Discord bot's setup, on the paths where the bot
 * starts. discord-registration.test.ts covers the refusals, which end before the
 * bridge connects; past the check a real bridge would open a local web server and
 * log in to Discord, so here the bridge is a fake that records its setup.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { log } from '../log.js';
import type { ChannelSetup } from './adapter.js';
import { getChannelAdapterExact, initChannelAdapters, registerChannelAdapter } from './channel-registry.js';
import { createDiscordBridge } from './discord.js';

const bridgeSetup = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./chat-sdk-bridge.js', () => ({
  registerBridgeInboundPolicy: () => {},
  createChatSdkBridge: ({ instance }: { instance: string }) => ({
    channelType: 'discord',
    instance,
    setup: bridgeSetup,
  }),
}));

// Every bot's token is its key in .env, so a stubbed Discord can tell them apart.
const KEY = 'a'.repeat(64);
vi.mock('../env.js', () => ({
  readEnvFile: (keys: string[]) =>
    Object.fromEntries(
      keys
        .filter((key) => /_(HANGING|REVOKED|FINE)$/.test(key))
        .map((key) => [key, key.startsWith('DISCORD_PUBLIC_KEY') ? KEY : key]),
    ),
}));

const setup = {} as ChannelSetup;

function bot(name: string) {
  return createDiscordBridge({
    envKeySuffix: name.toUpperCase(),
    instanceKey: `discord-${name}`,
    credentialCheckTimeoutMs: 50,
  })!;
}

/** A request that never answers and ends only when its signal aborts it. */
const hang = (init: RequestInit) =>
  new Promise<Response>((_resolve, reject) =>
    init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }),
  );

const discord = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

beforeEach(() => {
  vi.stubGlobal('fetch', discord);
  vi.spyOn(log, 'warn').mockImplementation(() => {});
  vi.spyOn(log, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  discord.mockReset();
  bridgeSetup.mockClear();
});

it('gives Discord 5 seconds by default', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  discord.mockResolvedValue(new Response(null, { status: 500 }));
  await createDiscordBridge({ envKeySuffix: 'FINE' })!.setup(setup);
  expect(timeout.mock.calls).toEqual([[5_000]]);
});

it.each([
  ['a request that never answers', hang, 'TimeoutError', 23],
  ['an abort', async () => Promise.reject(new DOMException('aborted', 'AbortError')), 'AbortError', 20],
  ['a plain error', async () => Promise.reject(new Error('quotes DISCORD_BOT_TOKEN_FINE')), 'Error', undefined],
  [
    'an unreachable Discord',
    async () => Promise.reject(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })),
    'TypeError',
    'ENOTFOUND',
  ],
])('starts the bot unchecked after %s, asking once and warning once', async (_what, answer, error, code) => {
  discord.mockImplementation((_url, init) => answer(init));
  await bot('fine').setup(setup);
  expect(bridgeSetup).toHaveBeenCalledTimes(1);
  expect(discord).toHaveBeenCalledTimes(1);
  // The whole warning, so neither the error's message nor its stack can carry the token.
  expect(vi.mocked(log.warn).mock.calls).toEqual([
    ['Discord credential check did not complete, starting unchecked', { instance: 'discord-fine', error, code }],
  ]);
});

it('a hanging bot starts, a refused bot stays down, and neither holds up the next one', async () => {
  discord.mockImplementation((_url, init) => {
    const token = (init.headers as Record<string, string>).Authorization;
    if (token.endsWith('_HANGING')) return hang(init);
    if (token.endsWith('_REVOKED')) return Promise.resolve(new Response(null, { status: 401 }));
    return Promise.resolve(Response.json({ id: 'DISCORD_APPLICATION_ID_FINE', verify_key: KEY }));
  });
  const names = ['hanging', 'revoked', 'fine'];
  for (const name of names) registerChannelAdapter(`discord-${name}`, { factory: () => bot(name) });
  await initChannelAdapters(() => setup);
  expect(names.filter((name) => getChannelAdapterExact(`discord-${name}`))).toEqual(['hanging', 'fine']);
});
