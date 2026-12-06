/**
 * The memory hook rides the SDK's flag-level settings: the runner writes no
 * Claude settings file. That its context reaches a real session at startup,
 * compaction and clear is claude.smoke.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

const calls: Array<{ settings: { hooks: unknown } }> = [];

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ options }: { options: (typeof calls)[number] }) => {
    calls.push(options);
    return (async function* () {
      yield { type: 'result', subtype: 'success', result: 'ok' };
    })();
  },
}));

const { MEMORY_SESSION_HOOK } = await import('../memory/session-hook.js');
await import('./index.js');
await import('../provider-contracts/index.js');
const { registerProviderMemorySessionHook } = await import('../provider-contracts/realize.js');
const { createProvider } = await import('./factory.js');

let configDir: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  calls.length = 0;
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-memory-hook-'));
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe('Claude memory SessionStart hook', () => {
  it('rides the flag-level settings and writes no settings file', () => {
    const provider = createProvider('claude');
    registerProviderMemorySessionHook('claude', provider, MEMORY_SESSION_HOOK);
    provider.query({ prompt: 'hi', cwd: '/workspace/agent' });

    expect(fs.readdirSync(configDir)).toEqual([]);
    expect(calls[0].settings.hooks).toEqual({
      SessionStart: [
        {
          matcher: 'startup|clear|compact',
          hooks: [{ type: 'command', command: 'bun /app/src/memory/hook.ts', timeout: 10 }],
        },
      ],
    });
  });

  it('leaves a FIFO settings.json alone instead of blocking on it', () => {
    const settingsFile = path.join(configDir, 'settings.json');
    expect(Bun.spawnSync(['mkfifo', settingsFile]).exitCode).toBe(0);
    // In a child with a deadline: a blocking open would hang this process,
    // where a test timeout cannot interrupt it.
    const src = path.resolve(import.meta.dir, '..');
    const modules = ['modules/index.ts', 'providers/index.ts', 'provider-contracts/index.ts'];
    const script = `
      ${modules.map((m) => `import ${JSON.stringify(path.join(src, m))};`).join('\n')}
      import { MEMORY_SESSION_HOOK } from ${JSON.stringify(path.join(src, 'memory/session-hook.ts'))};
      import { registerProviderMemorySessionHook } from ${JSON.stringify(path.join(src, 'provider-contracts/realize.ts'))};
      import { createProvider } from ${JSON.stringify(path.join(src, 'providers/factory.ts'))};
      registerProviderMemorySessionHook('claude', createProvider('claude'), MEMORY_SESSION_HOOK);
      console.log('returned');
    `;
    const child = Bun.spawnSync([process.execPath, '-e', script], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
      timeout: 10_000,
    });
    expect(child.signalCode ?? null).toBeNull();
    expect(child.stdout.toString()).toContain('returned');
    expect(child.stderr.toString()).toContain('not a regular file');
    expect(fs.lstatSync(settingsFile).isFIFO()).toBe(true);
  });

  it('leaves a symlinked settings.json and its target alone', () => {
    const target = path.join(configDir, 'elsewhere.json');
    fs.writeFileSync(target, '{"keep":true}');
    const settingsFile = path.join(configDir, 'settings.json');
    fs.symlinkSync(target, settingsFile);
    registerProviderMemorySessionHook('claude', createProvider('claude'), MEMORY_SESSION_HOOK);
    expect(fs.lstatSync(settingsFile).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf-8')).toBe('{"keep":true}');
  });

  it('leaves a directory at settings.json alone', () => {
    const settingsFile = path.join(configDir, 'settings.json');
    fs.mkdirSync(settingsFile);
    registerProviderMemorySessionHook('claude', createProvider('claude'), MEMORY_SESSION_HOOK);
    expect(fs.statSync(settingsFile).isDirectory()).toBe(true);
  });

  it('leaves a settings.json with broken JSON alone instead of throwing', () => {
    const settingsFile = path.join(configDir, 'settings.json');
    fs.writeFileSync(settingsFile, '{"hooks": ');
    expect(() =>
      registerProviderMemorySessionHook('claude', createProvider('claude'), MEMORY_SESSION_HOOK),
    ).not.toThrow();
    expect(fs.readFileSync(settingsFile, 'utf-8')).toBe('{"hooks": ');
  });

  it.skipIf(process.getuid?.() === 0)('leaves an unreadable settings.json alone instead of throwing', () => {
    const settingsFile = path.join(configDir, 'settings.json');
    fs.writeFileSync(settingsFile, '{}');
    fs.chmodSync(settingsFile, 0o000);
    expect(() =>
      registerProviderMemorySessionHook('claude', createProvider('claude'), MEMORY_SESSION_HOOK),
    ).not.toThrow();
    fs.chmodSync(settingsFile, 0o600);
    expect(fs.readFileSync(settingsFile, 'utf-8')).toBe('{}');
  });

  it('does not rewrite settings.json when nothing changed', () => {
    const settingsFile = path.join(configDir, 'settings.json');
    const provider = createProvider('claude');
    registerProviderMemorySessionHook('claude', provider, MEMORY_SESSION_HOOK);
    fs.utimesSync(settingsFile, 0, 0);
    registerProviderMemorySessionHook('claude', provider, MEMORY_SESSION_HOOK);
    expect(fs.statSync(settingsFile).mtimeMs).toBe(0);
    expect(fs.readdirSync(configDir)).toEqual(['settings.json']);
  });
});
