/**
 * Playground tool — runs an agent's project in a sandbox with no network, on the GPU if asked.
 *
 * Code running inside an agent's container makes requests through the gateway
 * with that agent's credentials, so for an agent holding the owner's mail "it
 * can't get out of the container" is the wrong boundary. This tool moves the
 * run out of the agent's container: the host copies the project and runs it
 * in a fresh container that reaches no gateway, destination, mount of the
 * agent's, or network. Everything the sandbox prints is re-checked here.
 */
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { AnchoredDir } from './anchored-dir.js';
import { DATA_DIR } from './config.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { readEnvFile } from './env.js';
import { log } from './log.js';
import { type PlaygroundRun, restartHold, restartRefusal } from './restart-warning.js';

const DEFAULT_IMAGE = 'nanoclaw-playground:latest';
const DEFAULT_TIMEOUT_S = 60;
export const MAX_TIMEOUT_S = 1800;
const MAX_PROJECT_FILES = 500;
export const MAX_PROJECT_FILE_BYTES = 2_000_000;
const MAX_PROJECT_BYTES = 20_000_000;
/** Other files the script leaves in /out (a census, a contact sheet): how many, and how big. */
export const MAX_OUTPUT_FILES = 16;
const MAX_OUTPUT_FILE_BYTES = 4_000_000;
const MAX_OUTPUT_BYTES = 16_000_000;
const OUTPUT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_OUTPUT = new Set(['log.txt', 'video.mp4']);
/**
 * Output files land in the agent's folder, where a CLAUDE.md or AGENTS.md would be loaded as
 * instructions; only data comes back.
 */
const DATA_OUTPUT_RE = /\.(png|json|csv|txt)$/i;
const DEFAULT_FPS = 30;
const MAX_FPS = 60;
/** Stills kept from a run, evenly spaced; every frame goes into the video. */
export const MAX_STILLS = 16;
const MAX_FRAME_BYTES = 1_000_000;
/** Above the runner's 9.5 MB ffmpeg cap plus its 5% margin; the runner keeps the video Discord-sized. */
export const MAX_VIDEO_BYTES = 10_000_000;
const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const FRAME_RE = /^frame-\d{6}\.png$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Where the agent's group folder is mounted inside its own container (see buildMounts in container-runner). */
export const AGENT_DIR = '/workspace/agent';
/** Results land here, under the agent's folder. */
const RESULTS_DIR = 'playground';
/** Older runs past this many are removed when a new run lands. */
export const KEEP_RUNS = 10;
const RUN_RE = /^\d{4}-\d{2}-\d{2}T[\dT-]+Z-[0-9a-f]{6}$/;
export const DEFAULT_MEMORY = '8g';
export const DEFAULT_CPUS = '1';
/** The smallest run memory the operator may set. */
const MIN_MEMORY_MB = 512;
const DEFAULT_GPU_IMAGE = 'nanoclaw-playground-gpu:latest';
const DEFAULT_GPU_TMP = '4g';
const DEFAULT_GPU_SHM = '2g';
const DEFAULT_GPU_GRACE_S = 300;
/** On a GPU run's sandbox only, so the operator can list what holds the card. */
const GPU_LABEL = 'nanoclaw-playground-gpu';
/**
 * The operator's hold on the GPU: while this file exists, new --gpu runs are refused and a GPU run
 * already going is warned and stopped. It sits in the install's data folder, which no agent's
 * container mounts, so no agent can set or lift it, and a restart keeps it.
 */
export const GPU_HOLD_FILE = path.join(DATA_DIR, 'playground-gpu-hold');
/** How often the host looks for a hold while a run is going. */
const HOLD_POLL_MS = 2000;
/** What the host allows past a run's stop for the runner to finish the video and send its results. */
export const FINISH_S = 180;

export interface PlaygroundConfig {
  agentGroups: Set<string>;
  image: string;
  dockerBin: string;
  /** How many runs may go at once, across every agent. */
  slots: number;
  /** Each run's memory, a docker size string ("8g"). */
  memory: string;
  /** Each run's CPUs, as docker's --cpus takes them. */
  cpus: string;
  /** --gpu runs: who may ask, their image and sizes, and the operator's hold. */
  gpu: {
    agentGroups: Set<string>;
    image: string;
    memory: string;
    /** The size of /tmp, which is also HOME, and of /dev/shm; both count inside `memory`. */
    tmp: string;
    shm: string;
    /** A host folder of model weights, mounted read-only at /weights; none when unset. */
    weights: string | null;
    /** Seconds a running GPU run has between a hold and its stop. */
    graceS: number;
    holdFile: string;
  };
}

/** A docker size string with a g or m suffix, in MiB, refused below `floorMb`. */
function sizeMb(key: string, value: string, floorMb: number): number {
  const m = /^(\d+)([gm])$/.exec(value);
  const mb = m ? Number(m[1]) * (m[2] === 'g' ? 1024 : 1) : NaN;
  if (!(mb >= floorMb)) {
    throw new Error(
      `${key} must be a size with a g or m suffix (16g, 512m), at least ${floorMb}m; the operator sets it in .env.`,
    );
  }
  return mb;
}

export function loadPlaygroundConfig(): PlaygroundConfig | null {
  const keys = [
    'PLAYGROUND_AGENT_GROUPS',
    'PLAYGROUND_IMAGE',
    'PLAYGROUND_DOCKER_BIN',
    'PLAYGROUND_SLOTS',
    'PLAYGROUND_MEMORY',
    'PLAYGROUND_CPUS',
    'PLAYGROUND_MEMORY_RESERVE',
    'PLAYGROUND_GPU_AGENT_GROUPS',
    'PLAYGROUND_GPU_IMAGE',
    'PLAYGROUND_GPU_MEMORY',
    'PLAYGROUND_GPU_TMP',
    'PLAYGROUND_GPU_SHM',
    'PLAYGROUND_GPU_WEIGHTS',
    'PLAYGROUND_GPU_GRACE',
  ];
  const file = readEnvFile(keys);
  const get = (k: string) => process.env[k] || file[k];
  const list = (k: string) =>
    (get(k) ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const groups = list('PLAYGROUND_AGENT_GROUPS');
  if (groups.length === 0) return null;
  // Not a number would compare false against every count and lift the limit; below 1 would refuse every
  // run as busy with none going.
  const slots = Number(get('PLAYGROUND_SLOTS') || 1);
  if (!(slots >= 1)) throw new Error('PLAYGROUND_SLOTS must be a number of at least 1; the operator sets it in .env.');
  const memory = get('PLAYGROUND_MEMORY') || DEFAULT_MEMORY;
  const memoryMb = sizeMb('PLAYGROUND_MEMORY', memory, MIN_MEMORY_MB);
  // Docker refuses more CPUs than the machine has, and the agent would see only "sandbox run failed".
  const cpus = Number(get('PLAYGROUND_CPUS') || DEFAULT_CPUS);
  const maxCpus = os.availableParallelism();
  if (!(cpus > 0 && cpus <= maxCpus)) {
    throw new Error(
      `PLAYGROUND_CPUS must be a number above 0 and at most ${maxCpus}, this machine's CPU count; ` +
        'the operator sets it in .env.',
    );
  }
  const gpuMemory = get('PLAYGROUND_GPU_MEMORY') || memory;
  const gpuMemoryMb = sizeMb('PLAYGROUND_GPU_MEMORY', gpuMemory, MIN_MEMORY_MB);
  const graceS = Number(get('PLAYGROUND_GPU_GRACE') || DEFAULT_GPU_GRACE_S);
  if (!(Number.isInteger(graceS) && graceS >= 0)) {
    throw new Error('PLAYGROUND_GPU_GRACE must be a whole number of seconds; the operator sets it in .env.');
  }
  // Every slot full at once must still leave the reserve for the host and the agents. A GPU run takes one
  // of the slots, so at most one of them holds the GPU run's memory.
  const reserve = get('PLAYGROUND_MEMORY_RESERVE') || '0g';
  const needMb =
    (slots - 1) * memoryMb + Math.max(memoryMb, gpuMemoryMb) + sizeMb('PLAYGROUND_MEMORY_RESERVE', reserve, 0);
  const totalMb = os.totalmem() / 2 ** 20;
  if (needMb > totalMb) {
    throw new Error(
      `PLAYGROUND_SLOTS (${slots}) runs at PLAYGROUND_MEMORY (${memory}), one of them at PLAYGROUND_GPU_MEMORY ` +
        `(${gpuMemory}) if larger, + PLAYGROUND_MEMORY_RESERVE (${reserve}) is ${needMb} MiB, more than the ` +
        `${Math.floor(totalMb)} MiB this machine has; the operator sets them in .env.`,
    );
  }
  const gpuTmp = get('PLAYGROUND_GPU_TMP') || DEFAULT_GPU_TMP;
  const gpuShm = get('PLAYGROUND_GPU_SHM') || DEFAULT_GPU_SHM;
  sizeMb('PLAYGROUND_GPU_TMP', gpuTmp, 1);
  sizeMb('PLAYGROUND_GPU_SHM', gpuShm, 1);
  return {
    agentGroups: new Set(groups),
    image: get('PLAYGROUND_IMAGE') || DEFAULT_IMAGE,
    dockerBin: get('PLAYGROUND_DOCKER_BIN') || CONTAINER_RUNTIME_BIN,
    slots,
    memory,
    cpus: String(cpus),
    gpu: {
      agentGroups: new Set(list('PLAYGROUND_GPU_AGENT_GROUPS')),
      image: get('PLAYGROUND_GPU_IMAGE') || DEFAULT_GPU_IMAGE,
      memory: gpuMemory,
      tmp: gpuTmp,
      shm: gpuShm,
      weights: get('PLAYGROUND_GPU_WEIGHTS') || null,
      graceS,
      holdFile: GPU_HOLD_FILE,
    },
  };
}

/** A folder the agent sees at `containerPath` and the host reads at `hostPath`. */
export interface ProjectRoot {
  containerPath: string;
  hostPath: string;
}

export interface ProjectFile {
  rel: string;
  data: Buffer;
}

/** Folders skipped when a project is copied: history the run doesn't need. */
const SKIP_DIRS = new Set(['.git']);
const MAX_DEPTH = 8;

/** Path segments without empty and `.` parts; `..` is refused. */
function splitPath(flag: string, p: string): string[] {
  const segs = p.split('/').filter((s) => s !== '' && s !== '.');
  if (segs.includes('..')) throw new Error(`--${flag} must not contain ..`);
  return segs;
}

/**
 * Read a project folder the agent names as it sees it: under /workspace/agent (or relative to it),
 * or under one of its read-only mounts in /workspace/extra. Every level is opened by descriptor
 * (AnchoredDir), so a link, a FIFO or a folder swapped mid-read is refused rather than followed;
 * the trees are agent-writable (the agent's own folder) or another agent's (a mounted workspace).
 * The files are read here, once, and the sandbox gets a host-owned copy.
 */
export function readProject(roots: ProjectRoot[], requested: unknown): ProjectFile[] {
  if (typeof requested !== 'string' || !requested.trim()) throw new Error('--dir is required');
  const req = requested.trim();
  const segs = splitPath('dir', req.startsWith('/') ? req : `${AGENT_DIR}/${req}`);
  let best: { root: ProjectRoot; depth: number } | null = null;
  for (const root of roots) {
    const rootSegs = root.containerPath.split('/').filter(Boolean);
    if (rootSegs.every((s, i) => segs[i] === s) && (!best || rootSegs.length > best.depth)) {
      best = { root, depth: rootSegs.length };
    }
  }
  if (!best) throw new Error(`--dir must be inside ${AGENT_DIR} or one of your mounts under /workspace/extra`);
  let top: AnchoredDir | null;
  try {
    top = AnchoredDir.open(best.root.hostPath, segs.slice(best.depth));
  } catch (err) {
    throw new Error(`--dir ${requested}: links are refused`, { cause: err });
  }
  if (!top) throw new Error(`--dir ${requested} does not exist`);
  const files: ProjectFile[] = [];
  let total = 0;
  const walk = (dir: AnchoredDir, prefix: string, depth: number): void => {
    for (const name of dir.entries().sort()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = dir.lstat(name);
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        if (depth >= MAX_DEPTH) throw new Error(`--dir is nested deeper than ${MAX_DEPTH} folders`);
        const sub = dir.openDir(name)!;
        try {
          walk(sub, rel, depth + 1);
        } finally {
          sub.close();
        }
      } else if (st.isFile()) {
        if (files.length >= MAX_PROJECT_FILES) throw new Error(`--dir has more than ${MAX_PROJECT_FILES} files`);
        const fd = dir.openReadFd(name);
        try {
          // Read at most one byte past the cap, so a file that grows while it is read still stops here.
          const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, MAX_PROJECT_FILE_BYTES) + 1);
          let n = 0;
          for (let r; n < buf.length && (r = fs.readSync(fd, buf, n, buf.length - n, null)) > 0;) n += r;
          if (n === buf.length && n <= MAX_PROJECT_FILE_BYTES) throw new Error(`${rel} changed while it was read`);
          if (n > MAX_PROJECT_FILE_BYTES) throw new Error(`${rel} is larger than ${MAX_PROJECT_FILE_BYTES} bytes`);
          total += n;
          if (total > MAX_PROJECT_BYTES) throw new Error(`--dir is larger than ${MAX_PROJECT_BYTES} bytes`);
          files.push({ rel, data: buf.subarray(0, n) });
        } finally {
          fs.closeSync(fd);
        }
      } else {
        throw new Error(`--dir holds ${rel}, which is a link or special file; those are refused`);
      }
    }
  };
  try {
    walk(top, '', 0);
  } finally {
    top.close();
  }
  return files;
}

/** The file the runner starts, relative to the project folder: JavaScript, or Python on a GPU run. */
export function parseEntry(value: unknown, files: ProjectFile[], gpu: boolean): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('--entry is required');
  const rel = splitPath('entry', value).join('/');
  if (value.trim().startsWith('/') || !(gpu ? /\.((m|c)?js|py)$/ : /\.(m|c)?js$/).test(rel)) {
    throw new Error(
      gpu
        ? '--entry must be a .js, .mjs, .cjs or .py file inside --dir'
        : '--entry must be a .js, .mjs or .cjs file inside --dir (a .py entry needs --gpu)',
    );
  }
  if (!files.some((f) => f.rel === rel)) throw new Error(`--entry ${rel} is not in --dir`);
  return rel;
}

/** Write the host-owned copy the sandbox mounts read-only at /work. */
function writeProject(dir: string, files: ProjectFile[]): void {
  fs.mkdirSync(dir, { mode: 0o755 });
  for (const f of files) {
    const p = path.join(dir, f.rel);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
    fs.writeFileSync(p, f.data, { mode: 0o644 });
  }
}

const MAX_SCRIPT_ARGS = 32;
const MAX_SCRIPT_ARG_LENGTH = 256;

/**
 * The script's arguments: a list (from `--stdin-json`) or one string split on whitespace. They reach
 * the script as argv, never through a shell; control characters are refused.
 */
export function parseScriptArgs(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return [];
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.trim().split(/\s+/) : null;
  if (!list || !list.every((a) => typeof a === 'string'))
    throw new Error('--args must be a string or a list of strings');
  if (list.length > MAX_SCRIPT_ARGS) throw new Error(`--args takes at most ${MAX_SCRIPT_ARGS} arguments`);
  for (const a of list as string[]) {
    // eslint-disable-next-line no-control-regex
    if (a.length > MAX_SCRIPT_ARG_LENGTH || /[\u0000-\u001f\u007f]/.test(a)) {
      throw new Error(`each argument must be at most ${MAX_SCRIPT_ARG_LENGTH} characters with no control characters`);
    }
  }
  return list as string[];
}

/** A whole number flag. A bare flag (which `ncl` reads as `true`) is refused, not taken as 1. */
function wholeNumber(flag: string, value: unknown, fallback: number, max: number, unit = ''): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new Error(`--${flag} must be a whole number${unit} from 1 to ${max}`);
  return n;
}

export const parseFps = (value: unknown): number => wholeNumber('fps', value, DEFAULT_FPS, MAX_FPS);
export const parseTimeout = (value: unknown): number =>
  wholeNumber('timeout', value, DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S, ' of seconds');

/** `--gpu` is a bare flag. */
export function parseGpu(value: unknown): boolean {
  if (value === undefined) return false;
  if (value === true) return true;
  throw new Error('--gpu takes no value');
}

/**
 * The sandbox: no network, read-only root, no capabilities, nobody, capped, the project and the host's
 * control folder read-only. A GPU run adds the card as a CDI device, which is the grant (the CPU image can
 * see the card too), its own image and sizes, the operator's weights at /weights, and a label the operator
 * finds it by.
 */
export function sandboxArgs(
  config: PlaygroundConfig,
  projectDir: string,
  opts: RunOptions,
  name: string,
  ctlDir: string,
): string[] {
  const gpu = opts.gpu ? config.gpu : null;
  const memory = gpu?.memory ?? config.memory;
  return [
    'run',
    '--rm',
    '--name',
    name,
    '--network',
    'none',
    '--read-only',
    '--tmpfs',
    '/out:rw,size=256m,mode=1777',
    '--tmpfs',
    // torch.compile loads the kernels it builds from /tmp, so a GPU run's /tmp is exec; CPU runs keep noexec.
    gpu ? `/tmp:rw,exec,size=${gpu.tmp},mode=1777` : '/tmp:rw,size=32m,mode=1777',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    '65534:65534',
    // Memory and swap together equal to memory alone: no swap.
    '--memory',
    memory,
    '--memory-swap',
    memory,
    '--cpus',
    config.cpus,
    '--pids-limit',
    '256',
    // A real PID 1 that reaps what the script leaves behind.
    '--init',
    '--mount',
    `type=bind,source=${projectDir},target=/work,readonly`,
    '--mount',
    `type=bind,source=${ctlDir},target=/ctl,readonly`,
    ...(gpu
      ? [
          '--label',
          GPU_LABEL,
          '--shm-size',
          gpu.shm,
          '--device',
          'nvidia.com/gpu=all',
          ...(gpu.weights ? ['--mount', `type=bind,source=${gpu.weights},target=/weights,readonly`] : []),
        ]
      : []),
    // Everything after the image goes to the runner, not to docker.
    gpu?.image ?? config.image,
    String(opts.timeoutS),
    String(opts.fps),
    opts.entry,
    ...opts.args,
  ];
}

export interface RunOptions {
  /** The file the runner starts, relative to the project folder. */
  entry: string;
  timeoutS: number;
  fps: number;
  /** Command-line arguments for the script, passed as argv with no shell. */
  args: string[];
  /** Run on the GPU image with the card. */
  gpu: boolean;
}

export interface PlaygroundOutput {
  exit: number | null;
  timedOut: boolean;
  /** Stopped by the operator: the hold on the GPU, a planned restart, or a stop of this one run. */
  held: boolean;
  /** Killed by the kernel at the memory cap. */
  oom: boolean;
  log: string;
  frameCount: number;
  videoFull: boolean;
  frames: { name: string; data: Buffer }[];
  files: { name: string; data: Buffer }[];
  /** Output files left out for not being data, by name. */
  dropped: string[];
  video: Buffer | null;
}

/**
 * A named file from one runner line, unless its name is taken. Names are compared without case: a
 * case-insensitive host disk would see LOG.txt as log.txt.
 */
function named(msg: Record<string, unknown>, taken: { name: string }[]): { name: string; data: Buffer } | null {
  const { name, b64 } = msg;
  if (typeof name !== 'string' || typeof b64 !== 'string') return null;
  if (taken.some((t) => t.name.toLowerCase() === name.toLowerCase())) return null;
  return { name, data: Buffer.from(b64, 'base64') };
}

/** Parse the runner's JSON lines, keeping only what passes every check. */
export function parseRunnerOutput(stdout: string): PlaygroundOutput {
  const out: PlaygroundOutput = {
    exit: null,
    timedOut: false,
    held: false,
    oom: false,
    log: '',
    frameCount: 0,
    videoFull: false,
    frames: [],
    files: [],
    dropped: [],
    video: null,
  };
  let fileBytes = 0;
  const chunks: Buffer[] = [];
  let videoBytes = 0;
  let sawResult = false;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.kind === 'result' && !sawResult) {
      sawResult = true;
      out.exit = typeof msg.exit === 'number' ? msg.exit : null;
      out.timedOut = msg.timed_out === true;
      out.held = msg.held === true;
      out.oom = msg.oom === true;
      out.log = typeof msg.log === 'string' ? msg.log.slice(-4000) : '';
      out.frameCount = typeof msg.frames === 'number' && Number.isInteger(msg.frames) ? Math.max(0, msg.frames) : 0;
      out.videoFull = msg.video_full === true;
    } else if (msg.kind === 'frame' && out.frames.length < MAX_STILLS) {
      const f = named(msg, out.frames);
      if (!f || !FRAME_RE.test(f.name) || f.data.length > MAX_FRAME_BYTES) continue;
      if (f.data.subarray(0, 8).equals(PNG_MAGIC)) out.frames.push(f);
    } else if (msg.kind === 'file' && out.files.length + out.dropped.length < MAX_OUTPUT_FILES) {
      const f = named(msg, out.files);
      if (!f || !OUTPUT_NAME_RE.test(f.name) || RESERVED_OUTPUT.has(f.name.toLowerCase())) continue;
      if (!DATA_OUTPUT_RE.test(f.name)) {
        out.dropped.push(f.name);
        continue;
      }
      if (/^frame-\d+\.png$/i.test(f.name) || f.data.length > MAX_OUTPUT_FILE_BYTES) continue;
      if (fileBytes + f.data.length > MAX_OUTPUT_BYTES) continue;
      fileBytes += f.data.length;
      out.files.push(f);
    } else if (msg.kind === 'video' && typeof msg.b64 === 'string' && videoBytes <= MAX_VIDEO_BYTES) {
      const chunk = Buffer.from(msg.b64, 'base64');
      videoBytes += chunk.length;
      chunks.push(chunk);
    }
  }
  // An MP4 starts with an ftyp box; anything else, or anything over the cap, is dropped whole.
  const video = Buffer.concat(chunks);
  if (videoBytes <= MAX_VIDEO_BYTES && video.subarray(4, 8).toString('latin1') === 'ftyp') out.video = video;
  if (!sawResult) throw new Error('the sandbox returned no result');
  return out;
}

/**
 * Runs a command and returns stdout; injectable for tests. A failure carries the command's exit code, and
 * whether its time limit ended it.
 */
export type Runner = (bin: string, args: string[], timeoutMs: number) => Promise<string>;

/** Docker's exit code when the sandbox's runner was killed (128 + SIGKILL). */
const RUNNER_KILLED = 137;

/** What the agent is told when its sandbox outlives the host's time limit, as one with a frozen runner does. */
export const NO_ANSWER = "the sandbox didn't answer within its time and was stopped, and its output is lost";

export const defaultRunner: Runner = (bin, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    // SIGKILL: the docker client only passes a SIGTERM on to the container and waits for that to end, which a
    // frozen runner never does.
    const limits = { timeout: timeoutMs, maxBuffer: MAX_STDOUT_BYTES, killSignal: 'SIGKILL' } as const;
    execFile(bin, args, limits, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const failed = new Error(`sandbox run failed: ${stderr.trim().slice(-500) || err.message}`);
      // No exit code when Node killed the command itself (its time limit, too much output).
      const exitCode = !err.killed && typeof err.code === 'number' ? err.code : null;
      // Node sets `killed` only when the time limit ended the command.
      reject(Object.assign(failed, { exitCode, timedOut: err.killed }));
    });
  });

let running = 0;
let gpuRunning = 0;
export const BUSY = 'Every playground slot is taken by another run; try again when one finishes.';
export const GPU_BUSY =
  'The GPU is taken by another run; try again when it finishes. Runs without --gpu can still start.';
export const GPU_HELD = 'The operator has taken the GPU back for now. Runs without --gpu can still start.';
export const GPU_DOCKER_ONLY = 'GPU runs need Docker; PLAYGROUND_DOCKER_BIN names another runtime.';

/** What decides whether a GPU run may start, as read just now. */
export interface GpuState {
  dockerBin: string;
  otherGpuRuns: number;
  held: boolean;
}

/** The GPU's state now; `mine` is 1 once the asking run has taken the GPU slot. */
export function gpuState(config: PlaygroundConfig, mine = 0): GpuState {
  return { dockerBin: config.dockerBin, otherGpuRuns: gpuRunning - mine, held: fs.existsSync(config.gpu.holdFile) };
}

/**
 * Why a GPU run can't start, or null. Podman takes the same device flag but reads the rest of the
 * posture its own way, so the GPU is Docker's only.
 */
export function gpuRefusal(s: GpuState): string | null {
  if (path.basename(s.dockerBin) !== 'docker') return GPU_DOCKER_ONLY;
  if (s.otherGpuRuns > 0) return GPU_BUSY;
  if (s.held) return GPU_HELD;
  return null;
}

/**
 * Remove sandboxes a previous host process left running: their results have nowhere to go, and each
 * holds its run's memory (PLAYGROUND_MEMORY, 8g unless the operator sets it) until its own time limit.
 */
async function removeLeftoverSandboxes(config: PlaygroundConfig, runner: Runner): Promise<void> {
  const out = await runner(config.dockerBin, ['ps', '-aq', '--filter', 'name=^nanoclaw-playground-'], 30_000);
  const ids = out.split('\n').filter((id) => /^[0-9a-f]{12,64}$/.test(id));
  if (ids.length) await runner(config.dockerBin, ['rm', '-f', ...ids], 30_000);
}

/**
 * The leftover sweep, started by this process's first run. Every run waits for it before starting its
 * sandbox, so a run that starts while the sweep is going is not swept away.
 */
let leftoverSweep: Promise<void> | undefined;

/** True while every slot holds a run. */
export function playgroundBusy(config: PlaygroundConfig): boolean {
  return running >= config.slots;
}

export function newRunId(): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
}

/** A docker size string as people say it: "16g" is "16 GB". */
const spoken = (size: string) => size.replace(/^(\d+)([gm])$/, (_, n: string, u: string) => `${n} ${u.toUpperCase()}B`);

/** The message the agent gets when its run ends. */
export function formatPlaygroundResult(r: PlaygroundResult): string {
  const size = `size: memory ${r.memory} (no swap), CPUs ${r.cpus}\n`;
  if (r.runner_killed) {
    return (
      `Playground run ${r.run}: killed with its runner, most likely at its memory cap; ` +
      `its output, frames and files were lost\n${size}`
    );
  }
  if (r.removed_at_hold) {
    return (
      `Playground run ${r.run}: stopped: operator hold; the sandbox did not finish within ${FINISH_S} s of the ` +
      `stop time and was removed, so its output, frames and files were lost\n${size}`
    );
  }
  const ending = r.held
    ? 'stopped: operator hold'
    : r.oom
      ? `ran out of memory at the ${spoken(r.memory)} cap`
      : r.timed_out
        ? 'stopped at the time limit'
        : `exit ${r.exit}`;
  return (
    `Playground run ${r.run}: ${ending}\n` +
    size +
    `${r.frame_count} frames${r.video_cut_short ? ' (the video stopped at its size limit)' : ''}\n` +
    (r.video ? `video: ${r.video}\n` : '') +
    (r.frames.length ? `stills:\n${r.frames.join('\n')}\n` : '') +
    (r.files.length ? `files:\n${r.files.join('\n')}\n` : '') +
    (r.dropped.length ? `dropped (not png, json, csv or txt):\n${r.dropped.join('\n')}\n` : '') +
    (r.log ? `output (tail):\n${r.log}` : 'no output')
  );
}

export interface PlaygroundResult {
  run: string;
  /** The size the run was given. */
  memory: string;
  cpus: string;
  exit: number | null;
  timed_out: boolean;
  held: boolean;
  oom: boolean;
  log: string;
  frame_count: number;
  video_cut_short: boolean;
  video: string | null;
  frames: string[];
  files: string[];
  dropped: string[];
  /** The runner died with the script (the kernel kills both at the memory cap now and then). */
  runner_killed?: boolean;
  /** The host removed a held run's sandbox, which had not finished by the stop time and its margin. */
  removed_at_hold?: boolean;
}

/**
 * Keep `finished`, the run whose results were just written, and the newest KEEP_RUNS - 1 others to finish.
 * A run's folder is made and filled when it ends, so its modified time is its finish; runs in several
 * slots end in a different order from the one they started in, which their names record, so ordering by
 * name would remove a long run's results just after they were handed back. `finished` is kept by name
 * because the clock can step back. Only names this tool makes are touched, and only their files; a run
 * folder the agent has put anything else in is left alone.
 */
function pruneRuns(results: AnchoredDir, finished: string): void {
  const runs = results
    .entries()
    .filter((n) => RUN_RE.test(n) && n !== finished)
    .flatMap((n) => {
      try {
        return [{ n, ended: results.lstat(n).mtimeMs }];
      } catch {
        return []; // Removed by the agent since the listing.
      }
    })
    .sort((a, b) => a.ended - b.ended || (a.n < b.n ? -1 : 1))
    .map((r) => r.n);
  for (const name of runs.slice(0, Math.max(0, runs.length - (KEEP_RUNS - 1)))) {
    try {
      const d = results.openDir(name);
      if (!d) continue;
      try {
        for (const f of d.entries()) if (d.lstat(f).isFile()) d.unlink(f);
      } finally {
        d.close();
      }
      results.rmdir(name);
    } catch {
      // Not ours to force; it stays.
    }
  }
}

/**
 * Run one project and write its results to `<groupDir>/playground/<run>/`, in one of the configured
 * slots; with every slot taken it is refused with BUSY. A GPU run also takes the one GPU slot, and is
 * refused while the operator holds the GPU; every run is refused while a restart is planned. Once a run
 * is going, either gives it a stop time in /ctl, and so does the operator's stop of this one run (in
 * `listed`). The earliest counts: the runner ends it there, with its results, and marks it in `listed`.
 * The first call in a process first removes every leftover `nanoclaw-playground-*` container through
 * `runner`, and every run waits for that before it starts its sandbox.
 *
 * The script and the runner share a user inside the sandbox, so the script can forge the runner's
 * output or kill it. That only lets it lie about its own run, which it controls anyway: every line
 * is re-checked by parseRunnerOutput and written into the agent's folder by descriptor.
 */
export async function runPlayground(
  config: PlaygroundConfig,
  groupDir: string,
  project: ProjectFile[],
  opts: RunOptions,
  {
    runner = defaultRunner,
    run = newRunId(),
    listed = { warned: false },
  }: { runner?: Runner; run?: string; listed?: Pick<PlaygroundRun, 'warned' | 'stopAt'> } = {},
): Promise<PlaygroundResult> {
  if (playgroundBusy(config)) throw new Error(BUSY);
  const gpuWhy = opts.gpu ? gpuRefusal(gpuState(config)) : null;
  if (gpuWhy) throw new Error(gpuWhy);
  running++;
  if (opts.gpu) gpuRunning++;
  let tmp: string | undefined;
  let holdWatch: NodeJS.Timeout | undefined;
  let backstop: NodeJS.Timeout | undefined;
  try {
    leftoverSweep ??= removeLeftoverSandboxes(config, runner).catch((err: unknown) =>
      log.warn('Could not remove leftover playground sandboxes', { err }),
    );
    await leftoverSweep;
    // After the sweep, so a hold set since the first check can't let a run start unwarned.
    const lastWhy = restartRefusal() ?? (opts.gpu ? gpuRefusal(gpuState(config, 1)) : null);
    if (lastWhy) throw new Error(lastWhy);
    const name = `nanoclaw-playground-${run.toLowerCase()}`;
    // mkdtemp makes the folder 0700, so other host users can't read the copy; the sandbox reaches the
    // project through its bind mount, which needs only the project folder itself to be readable.
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-playground-'));
    const projectDir = path.join(tmp, 'project');
    writeProject(projectDir, project);
    const memory = opts.gpu ? config.gpu.memory : config.memory;
    const ctlDir = path.join(tmp, 'ctl');
    fs.mkdirSync(ctlDir);
    let removedAtHold = false;
    let stopAt = Infinity;
    holdWatch = setInterval(() => {
      const gpuHeld = opts.gpu && fs.existsSync(config.gpu.holdFile);
      const due = Math.min(
        gpuHeld ? Date.now() + config.gpu.graceS * 1000 : Infinity,
        restartHold()?.stopAt ?? Infinity,
        listed.stopAt ?? Infinity,
      );
      // The stop time only ever moves earlier.
      if (due >= stopAt) return;
      stopAt = due;
      // The runner stops the script itself at the stop time; this is for a runner the script froze, or a
      // warning that could not be written.
      clearTimeout(backstop);
      backstop = setTimeout(
        () => {
          removedAtHold = true;
          void runner(config.dockerBin, ['rm', '-f', name], 30_000).catch(() => undefined);
        },
        stopAt + FINISH_S * 1000 - Date.now(),
      );
      // Written whole and renamed into place, since the script reads it too.
      const holdFile = path.join(ctlDir, 'hold.json');
      try {
        fs.writeFileSync(`${holdFile}.tmp`, JSON.stringify({ stop_at: new Date(stopAt).toISOString() }));
        fs.renameSync(`${holdFile}.tmp`, holdFile);
        listed.warned = true;
      } catch (err) {
        log.warn('Could not give a playground run its stop time', { run, err });
      }
    }, HOLD_POLL_MS);
    const lost = {
      run,
      memory,
      cpus: config.cpus,
      exit: null,
      timed_out: false,
      held: false,
      oom: false,
      log: '',
      frame_count: 0,
      video_cut_short: false,
      video: null,
      frames: [],
      files: [],
      dropped: [],
    };
    let stdout: string;
    try {
      stdout = await runner(
        config.dockerBin,
        sandboxArgs(config, projectDir, opts, name, ctlDir),
        // The runner's own deadline, then time to finish the video and print it.
        (opts.timeoutS + FINISH_S) * 1000,
      );
    } catch (err) {
      // A run killed from outside leaves its container behind; --rm only cleans up on a normal exit.
      await runner(config.dockerBin, ['rm', '-f', name], 30_000).catch((rmErr: Error) => {
        // --rm may have removed it already, or be doing so.
        if (/No such container|is already in progress/.test(rmErr.message)) return;
        log.warn('Could not remove a playground sandbox; it may still be running', { container: name, err: rmErr });
      });
      if (removedAtHold) return { ...lost, removed_at_hold: true };
      const { exitCode, timedOut } = err as { exitCode?: unknown; timedOut?: unknown };
      if (timedOut) throw new Error(NO_ANSWER, { cause: err });
      if (exitCode !== RUNNER_KILLED) throw err;
      return { ...lost, runner_killed: true };
    }
    const output = parseRunnerOutput(stdout);
    const results = AnchoredDir.open(groupDir, [RESULTS_DIR], true)!;
    try {
      const out = results.openDir(run, true)!;
      try {
        out.writeNewFile('log.txt', Buffer.from(output.log));
        for (const f of output.frames) out.writeNewFile(f.name, f.data);
        for (const f of output.files) out.writeNewFile(f.name, f.data);
        if (output.video) out.writeNewFile('video.mp4', output.video);
      } finally {
        out.close();
      }
      pruneRuns(results, run);
    } finally {
      results.close();
    }
    const shown = `${AGENT_DIR}/${RESULTS_DIR}/${run}`;
    return {
      run,
      memory,
      cpus: config.cpus,
      exit: output.exit,
      timed_out: output.timedOut,
      held: output.held,
      oom: output.oom,
      log: output.log,
      frame_count: output.frameCount,
      video_cut_short: output.videoFull,
      video: output.video ? `${shown}/video.mp4` : null,
      frames: output.frames.map((f) => `${shown}/${f.name}`),
      files: output.files.map((f) => `${shown}/${f.name}`),
      dropped: output.dropped,
    };
  } finally {
    clearInterval(holdWatch);
    clearTimeout(backstop);
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    running--;
    if (opts.gpu) gpuRunning--;
  }
}
