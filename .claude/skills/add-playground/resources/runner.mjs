// Playground runner: runs one agent project with no network and reports back.
//
// Baked into the playground image and started by the host's playground tool as
// `node /runner.mjs <timeout-seconds> <fps> <entry> [args...]`. The project is
// mounted read-only at /work; the runner starts `node /work/<entry> [args...]`,
// with Node's heap at about three quarters of the memory cap, or, for a .py
// entry (GPU runs only; the host refuses one elsewhere), `python3 /work/<entry>`,
// in its own process group with /out (a tmpfs) as its working folder, keeping
// only the last LOG_TAIL bytes of its output, in memory. The script asks the
// kernel to pick it first at the memory cap, so the runner lives to report it.
//
// A GPU run also gets /ctl, a folder only the host writes. When the operator
// takes the card back, the host puts hold.json there, {"stop_at": "<time>"};
// the script finds its path in PLAYGROUND_HOLD_FILE, and the runner moves its
// deadline to that time if it is earlier than the time limit.
//
// Frames are not capped by count. While the script runs, every PNG it saves in
// /out as frame-<number>.png is fed, in number order, to ffmpeg, which encodes
// one MP4 as the frames arrive, and is then deleted, so /out never fills. A
// frame is taken once a later-numbered frame exists or the script has exited,
// so a frame still being written is never read. Evenly spaced frames are kept
// in memory as stills: every stride-th frame, doubling the stride whenever more
// than MAX_STILLS are held. Only frame-*.png files are touched; other files the
// script leaves in /out (a census, a contact sheet) are sent back as they are.
//
// When the script exits or the timeout passes, the whole group is killed and
// the runner prints one JSON object per line on stdout:
//
//   {"kind": "result", "exit": <code or null>, "timed_out": <bool>, "held": <bool, stopped by
//    the operator's hold>, "oom": <bool, the kernel killed it at the memory cap>, "log": "<tail>",
//    "frames": <frames encoded>, "video_full": <bool, true if the size cap cut it short>}
//   {"kind": "frame", "name": "frame-000000.png", "b64": "..."}   (up to MAX_STILLS)
//   {"kind": "file", "name": "census.json", "b64": "..."}         (up to MAX_FILES)
//   {"kind": "video", "b64": "..."}                               (the MP4, in chunks)
//
// The host trusts none of it: it re-checks every name, size and file header.
// Its limits match these, so a well-behaved run never overflows what it reads.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const OUT = process.env.RUNNER_OUT || '/out';
const WORK = process.env.RUNNER_WORK || '/work';
const CTL = process.env.RUNNER_CTL || '/ctl';
const CGROUP = process.env.RUNNER_CGROUP || '/sys/fs/cgroup';
const HOLD_FILE = path.join(CTL, 'hold.json');
const VIDEO = path.join(OUT, '.video.mp4');
const LOG_TAIL = 4000;
const MAX_STILLS = 16;
const MAX_FRAME_BYTES = 1_000_000;
const MAX_FILES = 16;
const MAX_FILE_BYTES = 4_000_000;
const MAX_FILES_BYTES = 16_000_000;
const MAX_VIDEO_BYTES = 9_500_000; // fits a Discord upload
const VIDEO_CHUNK = 768 * 1024;
// After the time limit: how long to keep encoding frames already saved, and to finish the video.
// Together well inside the 180 s the host allows past the time limit.
const DRAIN_MS = 45_000;
const FINISH_MS = 90_000;
const FRAME_RE = /^frame-(\d{1,6})\.png$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const POLL_MS = 250;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (obj) => fs.writeSync(1, JSON.stringify(obj) + '\n');

class Encoder {
  proc = null;
  closed = false;
  count = 0;
  stride = 1;
  stills = []; // { index, name, data }

  constructor(fps) {
    this.fps = fps;
  }

  start() {
    // One thread each: the sandbox caps processes (threads count), and ffmpeg otherwise sizes its
    // thread pools from the host's cores. Even dimensions for yuv420p; -fs stops at the size cap.
    this.proc = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-threads',
        '1',
        '-filter_threads',
        '1',
        '-f',
        'image2pipe',
        '-framerate',
        String(this.fps),
        '-c:v',
        'png',
        '-i',
        '-',
        '-vf',
        'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-c:v',
        'libx264',
        '-threads',
        '1',
        '-preset',
        'veryfast',
        '-crf',
        '26',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-fs',
        String(MAX_VIDEO_BYTES),
        VIDEO,
      ],
      { stdio: ['pipe', 'ignore', 'ignore'] },
    );
    this.exited = new Promise((r) => this.proc.on('close', r));
    // A failed spawn, or ffmpeg stopping at the size cap, ends the video; later frames are dropped.
    this.proc.on('error', () => (this.closed = true));
    this.proc.on('close', () => (this.closed = true));
    this.proc.stdin.on('error', () => (this.closed = true));
  }

  async take(name) {
    const file = path.join(OUT, name);
    let data;
    try {
      if (fs.lstatSync(file).isFile()) data = fs.readFileSync(file);
    } catch {
      // unreadable: skipped
    }
    fs.rmSync(file, { recursive: true, force: true });
    if (!data?.subarray(0, 8).equals(PNG_MAGIC)) return;
    if (!this.proc) this.start();
    if (!this.closed && !this.proc.stdin.write(data)) {
      await new Promise((r) => {
        const go = () => {
          this.proc.stdin.off('drain', go);
          this.proc.off('close', go);
          r();
        };
        this.proc.stdin.once('drain', go);
        this.proc.once('close', go);
      });
    }
    if (this.count % this.stride === 0 && data.length <= MAX_FRAME_BYTES) {
      this.stills.push({ index: this.count, name: `frame-${String(this.count).padStart(6, '0')}.png`, data });
      if (this.stills.length > MAX_STILLS) {
        this.stride *= 2;
        this.stills = this.stills.filter((s) => s.index % this.stride === 0);
      }
    }
    this.count++;
  }

  // Close the video. True when the size cap cut it short.
  async finish() {
    if (!this.proc) return false;
    this.proc.stdin.end();
    const killer = setTimeout(() => this.proc.kill('SIGKILL'), FINISH_MS);
    await this.exited;
    clearTimeout(killer);
    try {
      return fs.statSync(VIDEO).size >= MAX_VIDEO_BYTES * 0.97;
    } catch {
      return false;
    }
  }
}

// Frame names in number order.
function pendingFrames() {
  const num = (n) => Number(FRAME_RE.exec(n)[1]);
  return fs
    .readdirSync(OUT)
    .filter((n) => FRAME_RE.test(n))
    .sort((a, b) => num(a) - num(b));
}

// Node's heap at about three quarters of the sandbox's memory cap, given the text of its own cgroup's
// memory.max, so a script of ordinary objects can use the memory the run was given; V8's default stops
// far short of a large cap. With no cap to read (no cgroup v2 file, or "max"), Node keeps its default.
export function heapArgs(memoryMax) {
  const max = Number(memoryMax);
  return max > 0 ? [`--max-old-space-size=${Math.floor((max * 0.75) / 2 ** 20)}`] : [];
}

// How many times the kernel has killed a process in this cgroup for memory, from memory.events.
export function oomKills(memoryEvents) {
  return Number(/^oom_kill (\d+)$/m.exec(memoryEvents)?.[1]);
}

function readCgroup(name) {
  try {
    return fs.readFileSync(path.join(CGROUP, name), 'utf8');
  } catch {
    return undefined; // no cgroup v2 file
  }
}

// The stop time in the operator's hold file, in ms; NaN, which compares false, while there is none.
function holdTime() {
  try {
    return Date.parse(JSON.parse(fs.readFileSync(HOLD_FILE, 'utf8')).stop_at);
  } catch {
    return NaN;
  }
}

async function main() {
  const [timeoutArg, fpsArg, entry, ...args] = process.argv.slice(2);
  const enc = new Encoder(Number(fpsArg) || 30);
  let tail = Buffer.alloc(0);
  const keep = (chunk) => {
    tail = Buffer.concat([tail, chunk]);
    if (tail.length > LOG_TAIL) tail = tail.subarray(tail.length - LOG_TAIL);
  };
  const script = path.join(WORK, entry);
  const command = entry.endsWith('.py')
    ? ['python3', script, ...args]
    : [process.execPath, ...heapArgs(readCgroup('memory.max')), script, ...args];
  // Only a GPU run has the control folder, and only it can be held.
  const holdable = fs.existsSync(CTL);
  // Through sh, so the script raises its own oom_score_adj before it starts: at the cap the kernel then
  // kills the script, not the runner (raising it needs no privilege).
  const child = spawn('/bin/sh', ['-c', 'echo 1000 > /proc/self/oom_score_adj; exec "$@"', 'sh', ...command], {
    cwd: OUT,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/tmp',
      NODE_ENV: 'production',
      ...(holdable && { PLAYGROUND_HOLD_FILE: HOLD_FILE }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  let code = null;
  let done = false;
  // 'exit', not 'close': a process the script left behind may hold its output open.
  child.on('exit', (c) => {
    code = c;
    done = true;
  });
  child.on('error', (err) => {
    keep(Buffer.from(`runner: could not start the script: ${err.message}\n`));
    done = true;
  });

  const limit = Date.now() + Number(timeoutArg) * 1000;
  let deadline = limit;
  let timedOut = false;
  let held = false;
  while (!done) {
    // A hold only moves the deadline earlier; on a tie the time limit names the result.
    const holdAt = holdable ? holdTime() : NaN;
    if (holdAt < deadline) deadline = holdAt;
    if (Date.now() >= deadline) {
      timedOut = deadline === limit;
      held = !timedOut;
      break;
    }
    // Every frame but the newest is finished: the script has moved on to a later one.
    for (const name of pendingFrames().slice(0, -1)) await enc.take(name);
    await sleep(POLL_MS);
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // already gone
  }
  if (timedOut) code = null;
  // The script ran out of memory if it ended with no exit code of its own while its sandbox counted a
  // memory kill. One stopped here was not killed for memory. One that exited after a child of it was
  // killed keeps its exit code.
  const oom = done && code === null && oomKills(readCgroup('memory.events')) > 0;

  const drainUntil = Date.now() + DRAIN_MS;
  for (const name of pendingFrames()) {
    if (Date.now() >= drainUntil) break; // frames past this point stay out of the video
    await enc.take(name);
  }
  const videoFull = await enc.finish();

  emit({
    kind: 'result',
    exit: code,
    timed_out: timedOut,
    held,
    oom,
    log: tail.toString('utf8'),
    frames: enc.count,
    video_full: videoFull,
  });

  for (const s of enc.stills) emit({ kind: 'frame', name: s.name, b64: s.data.toString('base64') });

  let sent = 0;
  let bytes = 0;
  for (const name of fs.readdirSync(OUT).sort()) {
    if (sent >= MAX_FILES || name.startsWith('.') || FRAME_RE.test(name)) continue;
    try {
      const file = path.join(OUT, name);
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > MAX_FILE_BYTES || bytes + st.size > MAX_FILES_BYTES) continue;
      const data = fs.readFileSync(file);
      emit({ kind: 'file', name, b64: data.toString('base64') });
      sent++;
      bytes += data.length;
    } catch {
      // unreadable: skipped
    }
  }

  try {
    const video = fs.readFileSync(VIDEO);
    if (video.length <= MAX_VIDEO_BYTES * 1.05) {
      for (let i = 0; i < video.length; i += VIDEO_CHUNK) {
        emit({ kind: 'video', b64: video.subarray(i, i + VIDEO_CHUNK).toString('base64') });
      }
    }
  } catch {
    // no video
  }
}

// Run as the image's entry point; a test imports heapArgs and oomKills alone.
if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
