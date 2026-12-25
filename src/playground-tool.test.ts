/**
 * The playground tool's own rules: the script is read once from inside the agent's folder, the sandbox
 * is started with no network and no privileges, and nothing the sandbox prints is trusted.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Hermetic: never read the install's real .env.
vi.mock('./env.js', () => ({ readEnvFile: () => ({}) }));
// Composing an agent's instructions needs the central DB, and the mounts test below only reads the mounts.
vi.mock('./project-doc-compose.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project-doc-compose.js')>()),
  composeSessionProjectDoc: vi.fn(),
}));

import {
  BUSY,
  defaultRunner,
  formatPlaygroundResult,
  GPU_BUSY,
  GPU_DOCKER_ONLY,
  GPU_HELD,
  GPU_HOLD_FILE,
  KEEP_RUNS,
  loadPlaygroundConfig,
  MAX_OUTPUT_FILES,
  MAX_PROJECT_FILE_BYTES,
  MAX_STILLS,
  MAX_VIDEO_BYTES,
  NO_ANSWER,
  parseEntry,
  parseFps,
  parseGpu,
  parseScriptArgs,
  parseRunnerOutput,
  parseTimeout,
  playgroundBusy,
  readProject,
  runPlayground,
  sandboxArgs,
  type Runner,
} from './playground-tool.js';
import { AnchoredDir } from './anchored-dir.js';
import { DATA_DIR, GROUPS_DIR } from './config.js';
import type { ContainerConfig } from './container-config.js';
import { buildMounts } from './container-runner.js';
import { log } from './log.js';
import { endRestart, type PlaygroundRun, warnRestart } from './restart-warning.js';
import type { AgentGroup, Session } from './types.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const line = (o: unknown) => JSON.stringify(o);
const result = (extra = {}) => line({ kind: 'result', exit: 0, timed_out: false, log: 'ok', ...extra });
const frame = (name: string, data = PNG) => line({ kind: 'frame', name, b64: data.toString('base64') });
const file = (name: string, data = Buffer.from('x')) => line({ kind: 'file', name, b64: data.toString('base64') });
const HOLD = path.join(os.tmpdir(), `gpu-hold-${process.pid}`);
const config = {
  agentGroups: new Set(['ag']),
  image: 'img',
  dockerBin: 'docker',
  slots: 1,
  memory: '8g',
  cpus: '1',
  gpu: {
    agentGroups: new Set(['ag']),
    image: 'gpu-img',
    memory: '12g',
    tmp: '4g',
    shm: '2g',
    weights: null,
    graceS: 300,
    holdFile: HOLD,
  },
};
const OPTS = { entry: 'main.js', timeoutS: 5, fps: 30, args: [], gpu: false };
const GPU_OPTS = { ...OPTS, entry: 'train.py', gpu: true };

let dir: string;
let group: string;
let shared: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'playground-'));
  group = path.join(dir, 'groups', 'steward');
  shared = path.join(dir, 'workbench', 'particle-life');
  fs.mkdirSync(path.join(group, 'sims', 'lib'), { recursive: true });
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(group, 'sims', 'main.js'), 'console.log("hi")\n');
  fs.writeFileSync(path.join(group, 'sims', 'lib', 'png.js'), 'module.exports = {}\n');
  fs.writeFileSync(path.join(shared, 'engine.js'), '// engine\n');
  fs.writeFileSync(path.join(dir, 'secret.env'), 'TOKEN=x\n');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(HOLD, { force: true });
});

describe('readProject', () => {
  const roots = () => [
    { containerPath: '/workspace/agent', hostPath: group },
    { containerPath: '/workspace/extra/particle-life', hostPath: shared },
  ];
  const names = (files: { rel: string }[]) => files.map((f) => f.rel);

  it('reads a project folder, by container path or relative path, skipping .git', () => {
    fs.mkdirSync(path.join(group, 'sims', '.git'));
    fs.writeFileSync(path.join(group, 'sims', '.git', 'HEAD'), 'x');
    expect(names(readProject(roots(), '/workspace/agent/sims'))).toEqual(['lib/png.js', 'main.js']);
    expect(names(readProject(roots(), 'sims'))).toEqual(['lib/png.js', 'main.js']);
  });

  it('reads from a read-only mount by the path the agent sees', () => {
    expect(names(readProject(roots(), '/workspace/extra/particle-life'))).toEqual(['engine.js']);
  });

  it('refuses paths outside, links, FIFOs and missing folders', () => {
    expect(() => readProject(roots(), '/etc')).toThrow(/must be inside/);
    expect(() => readProject(roots(), '../..')).toThrow(/\.\./);
    fs.symlinkSync(path.join(dir, 'secret.env'), path.join(group, 'sims', 'link.js'));
    expect(() => readProject(roots(), 'sims')).toThrow(/link or special file/);
    fs.unlinkSync(path.join(group, 'sims', 'link.js'));
    execFileSync('mkfifo', [path.join(group, 'sims', 'pipe.js')]);
    expect(() => readProject(roots(), 'sims')).toThrow(/link or special file/);
    fs.symlinkSync(dir, path.join(group, 'out'));
    expect(() => readProject(roots(), 'out')).toThrow(/links are refused/);
    expect(() => readProject(roots(), 'nope')).toThrow(/does not exist/);
  });

  it('refuses a project that is too big', () => {
    fs.writeFileSync(path.join(group, 'sims', 'big.js'), Buffer.alloc(MAX_PROJECT_FILE_BYTES + 1));
    expect(() => readProject(roots(), 'sims')).toThrow(/larger/);
  });
});

describe('parseEntry', () => {
  const files = [
    { rel: 'main.js', data: Buffer.from('') },
    { rel: 'lib/png.js', data: Buffer.from('') },
  ];
  it('accepts a JavaScript file in the project and nothing else', () => {
    expect(parseEntry('main.js', files, false)).toBe('main.js');
    expect(parseEntry('./lib/png.js', files, false)).toBe('lib/png.js');
    for (const bad of ['', '/main.js', '../main.js', 'other.js']) {
      expect(() => parseEntry(bad, files, false)).toThrow();
    }
  });

  it('takes a Python file on a GPU run only', () => {
    const withPy = [...files, { rel: 'train.py', data: Buffer.from('') }];
    expect(parseEntry('train.py', withPy, true)).toBe('train.py');
    expect(() => parseEntry('train.py', withPy, false)).toThrow('a .py entry needs --gpu');
  });
});

describe('parseGpu', () => {
  it('is a bare flag', () => {
    expect(parseGpu(undefined)).toBe(false);
    expect(parseGpu(true)).toBe(true);
    expect(() => parseGpu('all')).toThrow(/takes no value/);
  });
});

describe('parseTimeout', () => {
  it('script arguments come as a list or a whitespace-split string, no control characters', () => {
    expect(parseScriptArgs(undefined)).toEqual([]);
    expect(parseScriptArgs(' --seed 3  --steps 500 ')).toEqual(['--seed', '3', '--steps', '500']);
    expect(parseScriptArgs(['--name', 'two words'])).toEqual(['--name', 'two words']);
    expect(() => parseScriptArgs(['a\nb'])).toThrow();
    expect(() => parseScriptArgs([1])).toThrow();
    expect(() => parseScriptArgs(Array(33).fill('x'))).toThrow();
  });

  it('fps defaults to 30 and accepts 1..60 only', () => {
    expect(parseFps(undefined)).toBe(30);
    expect(parseFps('12')).toBe(12);
    for (const bad of ['0', '61', '2.5', 'x', true]) expect(() => parseFps(bad)).toThrow();
  });

  it('defaults to 60 and accepts 1..1800 only', () => {
    expect(parseTimeout(undefined)).toBe(60);
    expect(parseTimeout('120')).toBe(120);
    expect(parseTimeout('1800')).toBe(1800);
    for (const bad of ['0', '1801', '1.5', 'x', true]) expect(() => parseTimeout(bad)).toThrow();
  });
});

describe('sandboxArgs', () => {
  it('starts the sandbox with no network, no privileges and caps', () => {
    const args = sandboxArgs(
      config,
      '/tmp/x/project',
      { entry: 'main.js', timeoutS: 60, fps: 24, args: ['--seed', '3'], gpu: false },
      'n',
      '/tmp/x/ctl',
    ).join(' ');
    for (const part of [
      '--network none',
      '--read-only',
      '--cap-drop ALL',
      '--security-opt no-new-privileges',
      '--user 65534:65534',
      '--memory 8g',
      '--pids-limit 256',
      '--init',
      'type=bind,source=/tmp/x/project,target=/work,readonly',
      'type=bind,source=/tmp/x/ctl,target=/ctl,readonly',
      'img 60 24 main.js --seed 3',
    ]) {
      expect(args).toContain(part);
    }
    // No GPU for a CPU run, whatever its image: the device flag is the grant.
    expect(args).not.toMatch(/--privileged|--network host|docker.sock|--device|--gpus|--runtime|,exec|--label/);
  });

  it('gives a GPU run the card before the image, exactly once, with its own image, sizes and folders', () => {
    const weighted = { ...config, gpu: { ...config.gpu, weights: '/srv/weights' } };
    const args = sandboxArgs(weighted, '/tmp/x/project', { ...GPU_OPTS, args: ['--epochs', '2'] }, 'n', '/tmp/x/ctl');
    const image = args.indexOf('gpu-img');
    expect(args.filter((a) => a === 'nvidia.com/gpu=all')).toHaveLength(1);
    expect(args[args.indexOf('nvidia.com/gpu=all') - 1]).toBe('--device');
    expect(args.indexOf('nvidia.com/gpu=all')).toBeLessThan(image);
    expect(args.slice(image)).toEqual(['gpu-img', '5', '30', 'train.py', '--epochs', '2']);
    const joined = args.join(' ');
    for (const part of [
      '--network none',
      '--read-only',
      '--cap-drop ALL',
      '--user 65534:65534',
      '--memory 12g --memory-swap 12g',
      '--pids-limit 256',
      '/tmp:rw,exec,size=4g,mode=1777',
      '--label nanoclaw-playground-gpu',
      '--shm-size 2g',
      'type=bind,source=/tmp/x/ctl,target=/ctl,readonly',
      'type=bind,source=/srv/weights,target=/weights,readonly',
    ]) {
      expect(joined).toContain(part);
    }
    expect(sandboxArgs(config, '/p', GPU_OPTS, 'n', '/c').join(' ')).not.toContain('/weights');
  });
});

describe('defaultRunner', () => {
  it("returns the command's output", async () => {
    await expect(defaultRunner('sh', ['-c', 'echo out'], 10_000)).resolves.toBe('out\n');
  });

  it("carries the command's exit code when it fails", async () => {
    await expect(defaultRunner(process.execPath, ['-e', 'process.exit(137)'], 10_000)).rejects.toMatchObject({
      exitCode: 137,
    });
  });

  it('ends a command that ignores SIGTERM at its time limit, and says the limit ended it', async () => {
    await expect(defaultRunner('sh', ['-c', "trap '' TERM; exec sleep 9"], 1000)).rejects.toMatchObject({
      exitCode: null,
      timedOut: true,
    });
  }, 6000); // 5 s past the limit; the command itself takes 9 s
});

describe('parseRunnerOutput', () => {
  it('keeps only valid PNG frames with safe names, up to the cap', () => {
    const lines = [
      'noise',
      result({ exit: 3, log: 'tail' }),
      frame('frame-000001.png'),
      frame('../evil.png'),
      frame('frame-000002.png', Buffer.from('not a png')),
      frame('frame-000001.png'),
      ...Array.from({ length: 20 }, (_, i) => frame(`frame-0001${String(i).padStart(2, '0')}.png`)),
    ];
    const out = parseRunnerOutput(lines.join('\n'));
    expect(out.exit).toBe(3);
    expect(out.log).toBe('tail');
    expect(out.frames).toHaveLength(MAX_STILLS);
    expect(out.frames[0].name).toBe('frame-000001.png');
    expect(out.frames.map((f) => f.name)).not.toContain('../evil.png');
  });

  it('joins the video chunks and keeps only an MP4 under the cap', () => {
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(100)]);
    const chunk = (b: Buffer) => line({ kind: 'video', b64: b.toString('base64') });
    const ok = parseRunnerOutput(
      [result({ frames: 600, video_full: true }), chunk(mp4.subarray(0, 50)), chunk(mp4.subarray(50))].join('\n'),
    );
    expect(ok.video).toEqual(mp4);
    expect(ok.frameCount).toBe(600);
    expect(ok.videoFull).toBe(true);
    expect(parseRunnerOutput([result(), chunk(Buffer.from('not a video at all'))].join('\n')).video).toBeNull();
    const big = Buffer.concat([mp4, Buffer.alloc(MAX_VIDEO_BYTES)]);
    expect(parseRunnerOutput([result(), chunk(big)].join('\n')).video).toBeNull();
  });

  it('keeps other output files with plain names, never ones that pose as results or frames', () => {
    const out = parseRunnerOutput(
      [
        result(),
        file('census.json'),
        file('contact-sheet.png'),
        file('Plot.PNG'),
        file('../escape.json'),
        file('.hidden'),
        file('log.txt'),
        file('video.mp4'),
        file('frame-0001.png'),
        file('census.json'),
        file('LOG.TXT'),
        file('Census.json'),
      ].join('\n'),
    );
    expect(out.files.map((f) => f.name)).toEqual(['census.json', 'contact-sheet.png', 'Plot.PNG']);
    expect(out.dropped).toEqual([]);
  });

  it('counts dropped files against the same cap, so the message names at most that many', () => {
    const notes = Array.from({ length: MAX_OUTPUT_FILES + 4 }, (_, i) => file(`note-${i}.md`));
    const out = parseRunnerOutput([result(), ...notes].join('\n'));
    expect(out.dropped).toHaveLength(MAX_OUTPUT_FILES);
  });

  it('fails when the sandbox gave no result', () => {
    expect(() => parseRunnerOutput(frame('frame-000001.png'))).toThrow(/no result/);
  });
});

describe('loadPlaygroundConfig', () => {
  const KEYS = [
    'PLAYGROUND_AGENT_GROUPS',
    'PLAYGROUND_SLOTS',
    'PLAYGROUND_MEMORY',
    'PLAYGROUND_CPUS',
    'PLAYGROUND_MEMORY_RESERVE',
    'PLAYGROUND_GPU_MEMORY',
    'PLAYGROUND_GPU_TMP',
    'PLAYGROUND_GPU_SHM',
    'PLAYGROUND_GPU_GRACE',
  ];
  /** The memory and CPU arguments the sandbox gets under the current settings. */
  const size = () => {
    const args = sandboxArgs(loadPlaygroundConfig()!, '/p', OPTS, 'n', '/c');
    return args.slice(args.indexOf('--memory'), args.indexOf('--cpus') + 2);
  };
  beforeEach(() => {
    process.env.PLAYGROUND_AGENT_GROUPS = 'ag';
    // About what a 24 GB WSL machine with 8 CPUs reports: a 20 GB one reports 20003 MiB.
    vi.spyOn(os, 'totalmem').mockReturnValue(24_000 * 2 ** 20);
    vi.spyOn(os, 'availableParallelism').mockReturnValue(8);
  });
  afterEach(() => {
    for (const k of KEYS) delete process.env[k];
  });

  it('gives a run 8g of memory, no swap and one CPU when the size keys are unset', () => {
    expect(size()).toEqual(['--memory', '8g', '--memory-swap', '8g', '--cpus', '1']);
  });

  it('takes the run size from PLAYGROUND_MEMORY and PLAYGROUND_CPUS', () => {
    process.env.PLAYGROUND_MEMORY = '16g';
    process.env.PLAYGROUND_CPUS = '8';
    expect(size()).toEqual(['--memory', '16g', '--memory-swap', '16g', '--cpus', '8']);
  });

  it('refuses a bad size, naming the key and where the operator sets it', () => {
    const bad: [string, string][] = [
      ...['16', '0', '-1', 'Infinity', 'lots'].flatMap((v): [string, string][] => [
        ['PLAYGROUND_MEMORY', v],
        ['PLAYGROUND_CPUS', v],
      ]),
      ['PLAYGROUND_MEMORY', '511m'],
      ['PLAYGROUND_MEMORY_RESERVE', '7'],
      ['PLAYGROUND_GPU_MEMORY', '16'],
      ['PLAYGROUND_GPU_TMP', '4'],
      ['PLAYGROUND_GPU_SHM', 'lots'],
      ['PLAYGROUND_GPU_GRACE', '-1'],
      ['PLAYGROUND_GPU_GRACE', '2.5'],
    ];
    for (const [key, value] of bad) {
      process.env[key] = value;
      expect(() => loadPlaygroundConfig(), `${key}=${value}`).toThrow(
        new RegExp(`^${key} must .*; the operator sets it in \\.env\\.$`),
      );
      delete process.env[key];
    }
  });

  it('refuses a setup where every slot full plus the reserve is more than the machine has', () => {
    process.env.PLAYGROUND_MEMORY = '16g';
    process.env.PLAYGROUND_MEMORY_RESERVE = '8g';
    expect(() => loadPlaygroundConfig()).toThrow(
      'PLAYGROUND_SLOTS (1) runs at PLAYGROUND_MEMORY (16g), one of them at PLAYGROUND_GPU_MEMORY (16g) if ' +
        'larger, + PLAYGROUND_MEMORY_RESERVE (8g) is 24576 MiB, more than the 24000 MiB this machine has; the ' +
        'operator sets them in .env.',
    );
    process.env.PLAYGROUND_MEMORY_RESERVE = '7g';
    expect(loadPlaygroundConfig()?.memory).toBe('16g');
    process.env.PLAYGROUND_SLOTS = '2';
    expect(() => loadPlaygroundConfig()).toThrow(/^PLAYGROUND_SLOTS \(2\)/);
  });

  it('counts the GPU run in one slot at the larger of the two memories', () => {
    process.env.PLAYGROUND_SLOTS = '2';
    process.env.PLAYGROUND_MEMORY = '8g';
    // 8g + 16g is 24576 MiB, over the 24000 this machine has; 8g + 15g fits.
    process.env.PLAYGROUND_GPU_MEMORY = '16g';
    expect(() => loadPlaygroundConfig()).toThrow(/is 24576 MiB/);
    process.env.PLAYGROUND_GPU_MEMORY = '15g';
    expect(loadPlaygroundConfig()?.gpu.memory).toBe('15g');
  });

  it('gives GPU runs the CPU memory, a 4g /tmp, a 2g /dev/shm and five minutes of grace when unset', () => {
    expect(loadPlaygroundConfig()?.gpu).toMatchObject({ memory: '8g', tmp: '4g', shm: '2g', graceS: 300 });
  });

  it('takes the slot count from PLAYGROUND_SLOTS, 1 when unset, and refuses one that is not a number or below 1', () => {
    expect(loadPlaygroundConfig()?.slots).toBe(1);
    process.env.PLAYGROUND_SLOTS = '2';
    expect(loadPlaygroundConfig()?.slots).toBe(2);
    for (const bad of ['two', '0']) {
      process.env.PLAYGROUND_SLOTS = bad;
      expect(() => loadPlaygroundConfig()).toThrow(/PLAYGROUND_SLOTS/);
    }
  });
});

describe('runPlayground', () => {
  const PROJECT = [{ rel: 'main.js', data: Buffer.from('x') }];

  // A process's first run sweeps leftover sandboxes; it happens here, so each test's runner sees only its own run.
  beforeAll(async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'playground-sweep-'));
    await runPlayground(config, d, PROJECT, OPTS, { runner: async () => result() });
    fs.rmSync(d, { recursive: true, force: true });
  });

  it('runs a host-owned copy of the project and writes the results into the agent folder', async () => {
    let mounted = '';
    const runner: Runner = async (_bin, args) => {
      const bind = args.find((a) => a.startsWith('type=bind'))!;
      mounted = bind.split(',')[1].slice('source='.length);
      expect(fs.readFileSync(path.join(mounted, 'lib', 'png.js'), 'utf-8')).toBe('module.exports = {}\n');
      const census = line({ kind: 'file', name: 'census.json', b64: Buffer.from('{}').toString('base64') });
      return [result({ log: 'done' }), frame('frame-000001.png'), census].join('\n');
    };
    const project = readProject([{ containerPath: '/workspace/agent', hostPath: group }], 'sims');
    const r = await runPlayground(config, group, project, OPTS, { runner });
    expect(mounted.startsWith(group)).toBe(false);
    expect(fs.existsSync(mounted)).toBe(false);
    expect(r.frames).toEqual([`/workspace/agent/playground/${r.run}/frame-000001.png`]);
    expect(fs.readFileSync(path.join(group, 'playground', r.run, 'frame-000001.png'))).toEqual(PNG);
    expect(fs.readFileSync(path.join(group, 'playground', r.run, 'log.txt'), 'utf-8')).toBe('done');
    expect(r.files).toEqual([`/workspace/agent/playground/${r.run}/census.json`]);
    expect(fs.readFileSync(path.join(group, 'playground', r.run, 'census.json'), 'utf-8')).toBe('{}');
  });

  it('brings back only data files and names the ones it dropped', async () => {
    const runner: Runner = async () =>
      [result(), file('CLAUDE.md', Buffer.from('# instructions')), file('census.json', Buffer.from('{}'))].join('\n');
    const r = await runPlayground(config, group, PROJECT, OPTS, { runner });
    expect(fs.readdirSync(path.join(group, 'playground', r.run)).sort()).toEqual(['census.json', 'log.txt']);
    expect(formatPlaygroundResult(r)).toContain('dropped (not png, json, csv or txt):\nCLAUDE.md\n');
  });

  it('says in its result the memory and CPUs the run got', async () => {
    const big = { ...config, memory: '16g', cpus: '8' };
    const r = await runPlayground(big, group, PROJECT, OPTS, { runner: async () => result() });
    expect(formatPlaygroundResult(r)).toContain('\nsize: memory 16g (no swap), CPUs 8\n');
  });

  it('keeps the project copy in a folder only the host user can open', async () => {
    const runner: Runner = async (_bin, args) => {
      const src = args
        .find((a) => a.startsWith('type=bind'))!
        .split(',')[1]
        .slice('source='.length);
      expect(fs.statSync(path.dirname(src)).mode & 0o077).toBe(0);
      return result();
    };
    await runPlayground(config, group, PROJECT, OPTS, { runner });
  });

  it('refuses to write through a results folder the agent swapped for a link', async () => {
    fs.symlinkSync(dir, path.join(group, 'playground'));
    await expect(runPlayground(config, group, PROJECT, OPTS, { runner: async () => result() })).rejects.toThrow(
      /not a real directory/,
    );
    expect(fs.readdirSync(dir).sort()).toEqual(['groups', 'secret.env', 'workbench']);
  });

  it('keeps only the newest runs and leaves other folders alone', async () => {
    const results = path.join(group, 'playground');
    fs.mkdirSync(path.join(results, 'mine'), { recursive: true });
    for (let i = 0; i < KEEP_RUNS + 3; i++) {
      await runPlayground(config, group, PROJECT, OPTS, { runner: async () => result() });
    }
    const left = fs.readdirSync(results);
    expect(left).toContain('mine');
    expect(left.filter((n) => n !== 'mine')).toHaveLength(KEEP_RUNS);
  });

  /** KEEP_RUNS run folders that started after any run a test makes, last written at `at`. */
  function seedRuns(at: Date): string {
    const results = path.join(group, 'playground');
    for (let i = 0; i < KEEP_RUNS; i++) {
      const d = path.join(results, `2030-01-01T00-00-0${i}-000Z-00000${i}`);
      fs.mkdirSync(d, { recursive: true });
      fs.utimesSync(d, at, at);
    }
    return results;
  }

  it('keeps the folder of a run that ends after newer runs, through the next run to end too', async () => {
    const results = seedRuns(new Date(2020, 0, 1));
    const long = '2026-01-01T00-00-00-000Z-abcdef';
    await runPlayground(config, group, PROJECT, OPTS, { runner: async () => result(), run: long });
    await runPlayground(config, group, PROJECT, OPTS, {
      runner: async () => result(),
      run: '2031-01-01T00-00-00-000Z-abcdef',
    });
    expect(fs.existsSync(path.join(results, long, 'log.txt'))).toBe(true);
  });

  it('keeps the folder a run just wrote when the clock has gone back past the other runs', async () => {
    const results = seedRuns(new Date(Date.now() + 3_600_000));
    const run = '2026-01-01T00-00-00-000Z-abcdef';
    await runPlayground(config, group, PROJECT, OPTS, { runner: async () => result(), run });
    expect(fs.existsSync(path.join(results, run, 'log.txt'))).toBe(true);
  });

  it('finishes a run whose agent removes a run folder while it prunes', async () => {
    const results = seedRuns(new Date(2020, 0, 1));
    const gone = '2030-01-01T00-00-00-000Z-000000';
    const entries = AnchoredDir.prototype.entries;
    vi.spyOn(AnchoredDir.prototype, 'entries').mockImplementation(function (this: AnchoredDir) {
      const names = entries.call(this);
      if (names.includes(gone)) fs.rmdirSync(path.join(results, gone));
      return names;
    });
    const run = '2026-01-01T00-00-00-000Z-abcdef';
    await runPlayground(config, group, PROJECT, OPTS, { runner: async () => result(), run });
    expect(fs.existsSync(path.join(results, run, 'log.txt'))).toBe(true);
  });

  it('removes a container the run left behind when it fails', async () => {
    const calls: string[][] = [];
    const runner: Runner = async (_bin, args) => {
      calls.push(args);
      if (args[0] === 'run') throw new Error('killed');
      return '';
    };
    await expect(runPlayground(config, group, PROJECT, OPTS, { runner })).rejects.toThrow(/killed/);
    expect(calls[1].slice(0, 2)).toEqual(['rm', '-f']);
    expect(calls[1][2]).toBe(calls[0][calls[0].indexOf('--name') + 1]);
  });

  it('reports a run whose runner was killed with the script as a result with its size, not a failure', async () => {
    const runner: Runner = async (_bin, args) => {
      if (args[0] === 'run') throw Object.assign(new Error('sandbox run failed'), { exitCode: 137 });
      return '';
    };
    const r = await runPlayground({ ...config, memory: '16g', cpus: '8' }, group, PROJECT, OPTS, { runner });
    expect(formatPlaygroundResult(r)).toBe(
      `Playground run ${r.run}: killed with its runner, most likely at its memory cap; ` +
        'its output, frames and files were lost\nsize: memory 16g (no swap), CPUs 8\n',
    );
  });

  it('still fails a run whose sandbox exited with any other code', async () => {
    const runner: Runner = async (_bin, args) => {
      if (args[0] === 'run') throw Object.assign(new Error('sandbox run failed'), { exitCode: 143 });
      return '';
    };
    await expect(runPlayground(config, group, PROJECT, OPTS, { runner })).rejects.toThrow(/sandbox run failed/);
  });

  it('runs as many at once as there are slots and refuses the next with BUSY', async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const runner: Runner = async () => {
      await held;
      return result();
    };
    const two = { ...config, slots: 2 };
    const runs = [
      runPlayground(two, group, PROJECT, OPTS, { runner }),
      runPlayground(two, group, PROJECT, OPTS, { runner }),
    ];
    await expect(runPlayground(two, group, PROJECT, OPTS, { runner })).rejects.toThrow(BUSY);
    // The refused run took no slot, so it gave none back.
    expect(playgroundBusy(two)).toBe(true);
    finish();
    await Promise.all(runs);
  });

  it('frees the slot of a run that fails', async () => {
    const failing: Runner = async () => {
      throw new Error('killed');
    };
    await expect(runPlayground(config, group, PROJECT, OPTS, { runner: failing })).rejects.toThrow(/killed/);
    await expect(runPlayground(config, group, PROJECT, OPTS, { runner: async () => result() })).resolves.toMatchObject({
      exit: 0,
    });
  });

  describe('with the real defaultRunner and a stub docker', () => {
    const stubDocker = (script: string) => {
      const dockerBin = path.join(dir, 'docker');
      fs.writeFileSync(dockerBin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      // For the runs meant to reach their time limit.
      const runner: Runner = (bin, args) => defaultRunner(bin, args, 1000);
      return { cfg: { ...config, dockerBin }, runner };
    };

    it.each([
      ['a run whose sandbox cannot be removed', OPTS, 'echo "permission denied" >&2; exit 1'],
      ['a GPU run whose removal hangs', GPU_OPTS, 'exec sleep 9'],
    ])(
      'ends %s at the limit: the slot is back, the agent told, the sandbox logged',
      async (_what, opts, rm) => {
        const warned = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const { cfg, runner } = stubDocker(`if [ "$1" = rm ]; then ${rm}; fi\ntrap '' TERM; exec sleep 9`);
        const run = runPlayground(cfg, group, PROJECT, opts, { runner, run: 'R1' });
        await expect(run).rejects.toMatchObject({ message: NO_ANSWER });
        expect(warned.mock.calls).toEqual([
          [
            'Could not remove a playground sandbox; it may still be running',
            { container: 'nanoclaw-playground-r1', err: expect.any(Error) },
          ],
        ]);
        const next = runPlayground(cfg, group, PROJECT, opts, { runner: async () => result() });
        await expect(next).resolves.toMatchObject({ exit: 0 });
      },
      6000, // well before the stub's own end at 9 s
    );

    it.each([
      ['printed too much', 'exec head -c 70000000 /dev/zero'],
      ['was killed by something else', 'kill -9 $$'],
    ])('does not blame the time limit for a docker client that %s', async (_what, script) => {
      const { cfg } = stubDocker(`if [ "$1" = rm ]; then exit 0; fi\n${script}`);
      await expect(runPlayground(cfg, group, PROJECT, OPTS)).rejects.toThrow(/^sandbox run failed: /);
    });
  });

  it('logs nothing when --rm got to the sandbox of a failed run first', async () => {
    const warned = vi.spyOn(log, 'warn');
    for (const said of ['No such container: n', 'removal of container n is already in progress']) {
      const runner: Runner = async (_bin, args) => {
        throw new Error(args[0] === 'rm' ? `sandbox run failed: Error response from daemon: ${said}` : 'killed');
      };
      await expect(runPlayground(config, group, PROJECT, OPTS, { runner })).rejects.toThrow('killed');
    }
    expect(warned).not.toHaveBeenCalled();
  });

  it('starts no sandbox until the leftover sweep is done, so a run begun during it is not swept away', async () => {
    vi.resetModules();
    const fresh = await import('./playground-tool.js');
    let endSweep!: () => void;
    const sweeping = new Promise<void>((resolve) => (endSweep = resolve));
    const calls: string[] = [];
    const runner: Runner = async (_bin, args) => {
      calls.push(args[0]);
      if (args[0] !== 'ps') return result();
      await sweeping;
      return 'abcdef012345\n';
    };
    const two = { ...config, slots: 2 };
    const runs = [
      fresh.runPlayground(two, group, PROJECT, OPTS, { runner }),
      fresh.runPlayground(two, group, PROJECT, OPTS, { runner }),
    ];
    endSweep();
    await Promise.all(runs);
    expect(calls).toEqual(['ps', 'rm', 'run', 'run']);
  });

  it('says a run the kernel killed at its memory cap ran out of memory, at the cap of its kind of run', async () => {
    const big = { ...config, memory: '16g' };
    const runner: Runner = async () => result({ exit: null, oom: true, log: 'allocating' });
    expect(formatPlaygroundResult(await runPlayground(big, group, PROJECT, OPTS, { runner }))).toMatch(
      /^Playground run \S+: ran out of memory at the 16 GB cap\nsize: memory 16g/,
    );
    expect(formatPlaygroundResult(await runPlayground(big, group, PROJECT, GPU_OPTS, { runner }))).toMatch(
      /: ran out of memory at the 12 GB cap\nsize: memory 12g/,
    );
  });

  it('runs a GPU run in a general slot and the one GPU slot: a second is refused while CPU runs start', async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const runner: Runner = async () => {
      await held;
      return result();
    };
    const three = { ...config, slots: 3 };
    const gpuRun = runPlayground(three, group, PROJECT, GPU_OPTS, { runner });
    await expect(runPlayground(three, group, PROJECT, GPU_OPTS, { runner })).rejects.toThrow(GPU_BUSY);
    const cpuRun = runPlayground(three, group, PROJECT, OPTS, { runner });
    // Two of three slots taken: the GPU run's and the CPU run's.
    expect(playgroundBusy({ ...three, slots: 2 })).toBe(true);
    finish();
    await Promise.all([gpuRun, cpuRun]);
  });

  it('refuses a GPU run unless the runtime is Docker', async () => {
    const podman = { ...config, dockerBin: '/usr/bin/podman' };
    await expect(runPlayground(podman, group, PROJECT, GPU_OPTS, { runner: async () => result() })).rejects.toThrow(
      GPU_DOCKER_ONLY,
    );
  });

  it('refuses new GPU runs during a hold, still starts CPU runs, and starts GPU runs once it lifts', async () => {
    fs.writeFileSync(HOLD, '');
    await expect(runPlayground(config, group, PROJECT, GPU_OPTS, { runner: async () => result() })).rejects.toThrow(
      GPU_HELD,
    );
    await expect(runPlayground(config, group, PROJECT, OPTS, { runner: async () => result() })).resolves.toMatchObject({
      exit: 0,
    });
    fs.rmSync(HOLD);
    await expect(
      runPlayground(config, group, PROJECT, GPU_OPTS, { runner: async () => result() }),
    ).resolves.toMatchObject({ exit: 0 });
  });

  it('keeps the hold across a host restart', async () => {
    fs.writeFileSync(HOLD, '');
    vi.resetModules();
    const fresh = await import('./playground-tool.js');
    await expect(
      fresh.runPlayground(config, group, PROJECT, GPU_OPTS, { runner: async () => result() }),
    ).rejects.toThrow(GPU_HELD);
  });

  it('keeps the hold where no agent container mounts it', async () => {
    const agentGroup = { id: 'ag-gpu-hold', name: 'GPU hold', folder: 'gpu-hold-mounts' } as AgentGroup;
    const session = { id: 'sess-gpu-hold', agent_group_id: agentGroup.id, agent_provider: null } as Session;
    const containerConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: [],
    } as unknown as ContainerConfig;
    // The spawn path creates the group folder before it builds mounts.
    fs.mkdirSync(path.resolve(GROUPS_DIR, agentGroup.folder), { recursive: true });
    try {
      const mounts = await buildMounts(agentGroup, session, containerConfig, 'claude', {});
      expect(mounts.length).toBeGreaterThan(0);
      for (const m of mounts) {
        const inside = path.relative(m.hostPath, GPU_HOLD_FILE);
        expect(inside === '' || !(inside.startsWith('..') || path.isAbsolute(inside)), m.hostPath).toBe(false);
      }
    } finally {
      fs.rmSync(path.resolve(GROUPS_DIR, agentGroup.folder), { recursive: true, force: true });
      fs.rmSync(path.join(DATA_DIR, 'v2-sessions', agentGroup.id), { recursive: true, force: true });
    }
  });

  it('refuses at the last check, after the leftover sweep, a GPU run the hold caught after the first', async () => {
    vi.resetModules();
    const fresh = await import('./playground-tool.js');
    let endSweep!: () => void;
    const sweeping = new Promise<void>((resolve) => (endSweep = resolve));
    const calls: string[] = [];
    const runner: Runner = async (_bin, args) => {
      calls.push(args[0]);
      if (args[0] === 'ps') await sweeping;
      return result();
    };
    const run = fresh.runPlayground(config, group, PROJECT, GPU_OPTS, { runner });
    fs.writeFileSync(HOLD, '');
    endSweep();
    await expect(run).rejects.toThrow(GPU_HELD);
    expect(calls).toEqual(['ps']);
  });

  it('brings a held run back with the hold result and the files it saved', async () => {
    const runner: Runner = async () => [result({ exit: null, held: true }), file('step-1.txt')].join('\n');
    const r = await runPlayground(config, group, PROJECT, GPU_OPTS, { runner });
    expect(formatPlaygroundResult(r)).toMatch(/^Playground run \S+: stopped: operator hold\n[\s\S]*step-1\.txt/);
  });

  it('warns a running GPU run with its stop time, and removes its sandbox 180 s after that if it is still there', async () => {
    vi.useFakeTimers();
    const writes = vi.spyOn(fs, 'writeFileSync');
    try {
      let ctl = '';
      let removed!: () => void;
      const gone = new Promise<void>((resolve) => (removed = resolve));
      let removes = 0;
      const runner: Runner = async (_bin, args) => {
        if (args[0] === 'rm') {
          removes++;
          removed();
          return '';
        }
        ctl = args
          .find((a) => a.endsWith('target=/ctl,readonly'))!
          .split(',')[1]
          .slice('source='.length);
        await gone;
        throw Object.assign(new Error('sandbox run failed'), { exitCode: 137 });
      };
      const run = runPlayground(config, group, PROJECT, GPU_OPTS, { runner });
      await vi.advanceTimersByTimeAsync(0);
      fs.writeFileSync(HOLD, '');
      const seenBy = Date.now() + 2000;
      await vi.advanceTimersByTimeAsync(2000);
      const holdFile = path.join(ctl, 'hold.json');
      const stopAt = Date.parse(JSON.parse(fs.readFileSync(holdFile, 'utf-8')).stop_at);
      expect(stopAt).toBeLessThanOrEqual(seenBy + 300_000);
      expect(stopAt).toBeGreaterThan(seenBy + 300_000 - 2000);
      // Never written in place, where a script checking between steps could read half of it.
      expect(writes.mock.calls.map(([to]) => to)).not.toContain(holdFile);
      // The stop time is given once and never moves.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(Date.parse(JSON.parse(fs.readFileSync(holdFile, 'utf-8')).stop_at)).toBe(stopAt);
      await vi.advanceTimersByTimeAsync(stopAt + 179_000 - Date.now());
      expect(removes).toBe(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(formatPlaygroundResult(await run)).toMatch(
        /: stopped: operator hold; the sandbox did not finish within 180 s of the stop time and was removed/,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays up and still removes the sandbox at the backstop when the warning cannot be written', async () => {
    vi.useFakeTimers();
    const listed = { warned: false };
    try {
      let ctl = '';
      let removed!: () => void;
      const gone = new Promise<void>((resolve) => (removed = resolve));
      const runner: Runner = async (_bin, args) => {
        if (args[0] === 'rm') {
          removed();
          return '';
        }
        ctl = args
          .find((a) => a.endsWith('target=/ctl,readonly'))!
          .split(',')[1]
          .slice('source='.length);
        await gone;
        throw Object.assign(new Error('sandbox run failed'), { exitCode: 137 });
      };
      const write = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((to, ...rest) => {
        if (ctl && String(to).startsWith(ctl)) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        return write(to, ...rest);
      });
      const run = runPlayground(config, group, PROJECT, GPU_OPTS, { runner, listed });
      await vi.advanceTimersByTimeAsync(0);
      write(HOLD, '');
      await vi.advanceTimersByTimeAsync(2000);
      expect(listed.warned).toBe(false);
      await vi.advanceTimersByTimeAsync((300 + 180) * 1000);
      expect(formatPlaygroundResult(await run)).toMatch(/: stopped: operator hold; the sandbox did not finish/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a CPU run alone while the GPU is held', async () => {
    vi.useFakeTimers();
    try {
      fs.writeFileSync(HOLD, '');
      let finish!: () => void;
      const going = new Promise<void>((resolve) => (finish = resolve));
      const runner = vi.fn<Runner>(async () => {
        await going;
        return result();
      });
      const run = runPlayground(config, group, PROJECT, OPTS, { runner });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(runner.mock.calls.filter(([, args]) => args[0] === 'rm')).toEqual([]);
      finish();
      await run;
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves nothing polling or waiting once a GPU run ends, warned or not', async () => {
    vi.useFakeTimers();
    try {
      await runPlayground(config, group, PROJECT, GPU_OPTS, { runner: async () => result() });
      expect(vi.getTimerCount()).toBe(0);
      let finish!: () => void;
      const going = new Promise<void>((resolve) => (finish = resolve));
      const runner: Runner = async () => {
        await going;
        return result({ exit: null, held: true });
      };
      const run = runPlayground(config, group, PROJECT, GPU_OPTS, { runner });
      await vi.advanceTimersByTimeAsync(0);
      fs.writeFileSync(HOLD, '');
      await vi.advanceTimersByTimeAsync(2000);
      finish();
      await run;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('while a restart is planned, or one run is being stopped', () => {
    const quiet = {
      working: async () => [{ name: 'Seat', session: { id: 's' } as Session }],
      tell: async () => undefined,
    };
    let warning: Promise<unknown>;
    const plan = () => void (warning = warnRestart('gateway', 'an upgrade', quiet).catch(() => undefined));

    beforeEach(() => void vi.useFakeTimers());
    afterEach(async () => {
      await endRestart(quiet).catch(() => undefined); // none was planned
      await vi.advanceTimersByTimeAsync(2000);
      await warning;
      vi.useRealTimers();
    });

    /** A run that goes on until its sandbox is removed, with the stop time in its hold file. */
    async function start(opts: typeof OPTS, cfg = config) {
      let finish!: () => void;
      const going = new Promise<void>((resolve) => (finish = resolve));
      let ctl = '';
      const removed: number[] = [];
      const runner: Runner = async (_bin, args) => {
        if (args[0] === 'rm') {
          removed.push(Date.now());
          finish();
          return '';
        }
        ctl = args
          .find((a) => a.endsWith('target=/ctl,readonly'))!
          .split(',')[1]
          .slice('source='.length);
        await going;
        return result();
      };
      const listed: Pick<PlaygroundRun, 'warned' | 'stopAt'> = { warned: false };
      const run = runPlayground(cfg, group, PROJECT, opts, { runner, listed });
      await vi.advanceTimersByTimeAsync(0);
      const stopAt = () => Date.parse(JSON.parse(fs.readFileSync(path.join(ctl, 'hold.json'), 'utf-8')).stop_at);
      return { run, listed, stopAt, removed, finish };
    }

    it('starts no run, even one the plan caught at its leftover sweep', async () => {
      const runner = vi.fn<Runner>(async () => result());
      plan();
      await expect(runPlayground(config, group, PROJECT, OPTS, { runner })).rejects.toThrow(
        /^A restart of the OneCLI gateway is planned for .*: an upgrade\./,
      );
      expect(runner.mock.calls.filter(([, args]) => args[0] === 'run')).toEqual([]);
    });

    it('stops a CPU run already going at the time of the restart, and removes its sandbox 180 s later', async () => {
      const r = await start(OPTS);
      const due = Date.now() + 300_000;
      plan();
      await vi.advanceTimersByTimeAsync(2000);
      expect(r.stopAt()).toBe(due);
      expect(r.listed.warned).toBe(true);
      await vi.advanceTimersByTimeAsync(due + 179_000 - Date.now());
      expect(r.removed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(r.removed).toEqual([due + 180_000]);
      await r.run;
    });

    it('stops a run at its own stop time, and no other run', async () => {
      const cfg = { ...config, slots: 2 };
      const r = await start(OPTS, cfg);
      const other = await start(OPTS, cfg);
      const due = Date.now() + 300_000;
      r.listed.stopAt = due;
      await vi.advanceTimersByTimeAsync(2000);
      expect(r.stopAt()).toBe(due);
      expect([r.listed.warned, other.listed.warned]).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(due + 180_000 - Date.now());
      expect([r.removed, other.removed]).toEqual([[due + 180_000], []]);
      other.finish();
      await Promise.all([r.run, other.run]);
    });

    it.each([
      ['keeps the stop time of a GPU hold that comes before the restart', 60, 60],
      ['moves the stop time of a GPU hold that comes after the restart, and the removal with it', 900, 300],
    ])('%s', async (_name, graceS, stopsAfterS) => {
      const r = await start(GPU_OPTS, { ...config, gpu: { ...config.gpu, graceS } });
      fs.writeFileSync(HOLD, '');
      await vi.advanceTimersByTimeAsync(2000);
      const due = Date.now() + stopsAfterS * 1000;
      plan();
      await vi.advanceTimersByTimeAsync(4000);
      expect(r.stopAt()).toBe(due);
      await vi.advanceTimersByTimeAsync(1_200_000);
      expect(r.removed).toEqual([due + 180_000]);
      await r.run;
    });
  });

  it('runs on when the leftover sweep fails, now and on every later run', async () => {
    vi.resetModules();
    const fresh = await import('./playground-tool.js');
    const runner: Runner = async (_bin, args) => {
      if (args[0] === 'ps') throw new Error('docker is not answering');
      return result();
    };
    for (let i = 0; i < 2; i++) {
      await expect(fresh.runPlayground(config, group, PROJECT, OPTS, { runner })).resolves.toMatchObject({ exit: 0 });
    }
  });
});

describe('the operator hold command', () => {
  const hold = (cwd: string, ...args: string[]) =>
    spawnSync(path.resolve('node_modules/.bin/tsx'), [path.resolve('scripts/playground-gpu-hold.ts'), ...args], {
      cwd,
      encoding: 'utf-8',
      timeout: 60_000,
    });

  it('sets, reports and lifts the hold of the install it runs in, and refuses to run outside one', () => {
    const install = path.join(dir, 'install');
    fs.mkdirSync(path.join(install, 'data'), { recursive: true });
    fs.writeFileSync(path.join(install, 'data', 'v2.db'), '');
    const held = path.join(install, 'data', 'playground-gpu-hold');

    let r = hold(install, 'on');
    expect(r.status).toBe(0);
    expect(fs.existsSync(held)).toBe(true);
    expect(r.stdout).toContain(`The GPU is held (${held})`);
    expect(hold(install).stdout).toContain('The GPU is held');
    r = hold(install, 'off');
    expect(fs.existsSync(held)).toBe(false);
    expect(r.stdout).toMatch(/The GPU is not held \(.+\)\. A GPU run already told its stop time still stops then/);

    // From anywhere else it would set or clear a file the host never reads.
    fs.writeFileSync(held, '');
    r = hold(dir, 'off');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('Run it from the install root');
    expect(fs.existsSync(held)).toBe(true);
  });
});
