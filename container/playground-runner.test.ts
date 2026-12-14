import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { heapArgs, oomKills } from './playground/runner.mjs';

// The runner's heap rule, on the text its sandbox's cgroup memory.max would hold.
describe('playground runner heap', () => {
  it("sets Node's heap to three quarters of the run's memory cap", () => {
    expect(heapArgs('8589934592\n')).toEqual(['--max-old-space-size=6144']);
  });

  it("leaves Node's default heap when there is no cap to read", () => {
    expect(heapArgs('max\n')).toEqual([]);
  });
});

describe('playground runner memory events', () => {
  it('reads the oom_kill count', () => {
    expect(oomKills('low 0\nhigh 0\nmax 3\noom 1\noom_kill 2\noom_group_kill 0\n')).toBe(2);
  });
});

// The real runner, with temp folders for /work, /out, /ctl and the cgroup.
describe('playground runner', () => {
  const RUNNER = path.resolve('container/playground/runner.mjs');
  let root: string;
  let work: string;
  let ctl: string;
  let cgroup: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'));
    work = path.join(root, 'work');
    ctl = path.join(root, 'ctl');
    cgroup = path.join(root, 'cgroup');
    for (const d of [work, path.join(root, 'out'), cgroup]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(cgroup, 'memory.events'), 'oom 0\noom_kill 0\n');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /** Run `entry` (written from `source`) for at most `timeoutS`; `during` runs once it has started. */
  async function run(entry: string, source: string, timeoutS: number, during?: () => void) {
    fs.writeFileSync(path.join(work, entry), source);
    const env = {
      ...process.env,
      RUNNER_OUT: path.join(root, 'out'),
      RUNNER_WORK: work,
      RUNNER_CTL: ctl,
      RUNNER_CGROUP: cgroup,
    };
    const child = spawn(process.execPath, [RUNNER, String(timeoutS), '30', entry], { env });
    let stdout = '';
    child.stdout.on('data', (c) => (stdout += c));
    during?.();
    await new Promise((r) => child.on('close', r));
    const lines = stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const files = Object.fromEntries(
      lines.filter((l) => l.kind === 'file').map((l) => [l.name, Buffer.from(l.b64, 'base64').toString()]),
    );
    return { result: lines.find((l) => l.kind === 'result'), files };
  }

  /** The operator's hold, as the host writes it, `inMs` from now. */
  const hold = (inMs: number) =>
    fs.writeFileSync(
      path.join(ctl, 'hold.json'),
      JSON.stringify({ stop_at: new Date(Date.now() + inMs).toISOString() }),
    );

  it('starts a .py entry with python3', async () => {
    const { result } = await run('main.py', 'print("from python")\n', 20);
    expect(result).toMatchObject({ exit: 0, log: 'from python\n' });
  });

  it('asks the kernel to kill the script first at the memory cap', async () => {
    const { result } = await run('main.py', 'print(open("/proc/self/oom_score_adj").read().strip())\n', 20);
    expect(result.log).toBe('1000\n');
  });

  it('says the kernel killed the script at the memory cap when memory.events counts a kill', async () => {
    const events = path.join(cgroup, 'memory.events');
    const { result } = await run(
      'main.js',
      `require('fs').writeFileSync(${JSON.stringify(events)}, 'oom 1\\noom_kill 1\\n');\n` +
        "process.kill(process.pid, 'SIGKILL');\n",
      20,
    );
    expect(result).toMatchObject({ exit: null, oom: true, timed_out: false });
  });

  it('does not call a script that killed itself out of memory', async () => {
    const { result } = await run('main.js', "process.kill(process.pid, 'SIGKILL');\n", 20);
    expect(result).toMatchObject({ exit: null, oom: false });
  });

  it('gives the time-limit result to a script that outlived a memory kill in its sandbox', async () => {
    fs.writeFileSync(path.join(cgroup, 'memory.events'), 'oom 1\noom_kill 1\n');
    const { result } = await run('main.js', 'setInterval(() => {}, 1000);\n', 1);
    expect(result).toMatchObject({ timed_out: true, oom: false });
  });

  it('keeps the exit code of a script that ended itself after a process in its sandbox was killed for memory', async () => {
    const events = path.join(cgroup, 'memory.events');
    const { result } = await run(
      'main.js',
      `require('fs').writeFileSync(${JSON.stringify(events)}, 'oom 1\\noom_kill 1\\n');\n`,
      20,
    );
    expect(result).toMatchObject({ exit: 0, oom: false });
  });

  it('gives a GPU run the hold file, and a script that waits for it saves its work and exits cleanly', async () => {
    fs.mkdirSync(ctl);
    const { result, files } = await run(
      'main.js',
      "const fs = require('fs');\n" +
        'const t = setInterval(() => {\n' +
        '  if (!fs.existsSync(process.env.PLAYGROUND_HOLD_FILE)) return;\n' +
        "  fs.writeFileSync('saved.txt', fs.readFileSync(process.env.PLAYGROUND_HOLD_FILE));\n" +
        '  clearInterval(t);\n' +
        '}, 50);\n',
      20,
      () => setTimeout(() => hold(10_000), 500),
    );
    expect(result).toMatchObject({ exit: 0, held: false, timed_out: false });
    expect(JSON.parse(files['saved.txt']).stop_at).toMatch(/^\d{4}-/);
  });

  it('stops a GPU run still going at the stop time with the hold result and what it saved', async () => {
    fs.mkdirSync(ctl);
    const { result, files } = await run(
      'main.js',
      "require('fs').writeFileSync('step-1.txt', 'one');\nsetInterval(() => {}, 1000);\n",
      20,
      // The hold comes once the script has saved its step, however long it took to start.
      () => {
        const saved = setInterval(() => {
          if (!fs.existsSync(path.join(root, 'out', 'step-1.txt'))) return;
          clearInterval(saved);
          hold(200);
        }, 20);
      },
    );
    expect(result).toMatchObject({ exit: null, held: true, timed_out: false });
    expect(files['step-1.txt']).toBe('one');
  });

  it('gives the time-limit result when the time limit comes before the stop time', async () => {
    fs.mkdirSync(ctl);
    const { result } = await run('main.js', 'setInterval(() => {}, 1000);\n', 1, () => hold(5000));
    expect(result).toMatchObject({ held: false, timed_out: true });
  });

  it('gives a CPU run, which has no control folder, no hold file and no hold', async () => {
    // The script makes the folder and a hold already due, so both come after the runner's look at its start.
    const { result } = await run(
      'main.js',
      "const fs = require('fs');\n" +
        `fs.mkdirSync(${JSON.stringify(ctl)});\n` +
        `fs.writeFileSync(${JSON.stringify(path.join(ctl, 'hold.json'))}, JSON.stringify({ stop_at: new Date(0).toISOString() }));\n` +
        'console.log(String(process.env.PLAYGROUND_HOLD_FILE)); setTimeout(() => {}, 1000);\n',
      20,
    );
    expect(result).toMatchObject({ exit: 0, held: false, log: 'undefined\n' });
  });
});
