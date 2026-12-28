/**
 * The FLUX.2 klein example's own decisions: its prompt, the model's files, the card's free memory and the
 * picture's size. PyTorch, diffusers, nvidia-smi and the picture itself are stand-ins; only a GPU run of
 * the image shows a real picture.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const EXAMPLE = path.resolve('container/playground/flux2-klein.py');
const MIB = 2 ** 20;

// Starts the example as a project does, with its folders moved under `root`.
const HARNESS = `
import importlib.util, os, sys
from pathlib import Path
root = Path(sys.argv.pop(1))
spec = importlib.util.spec_from_file_location("example", ${JSON.stringify(EXAMPLE)})
example = importlib.util.module_from_spec(spec)
spec.loader.exec_module(example)
example.WEIGHTS, example.WORK, example.FILE_LIST = root / "weights", root / "work", root / "files"
class Picture:
    def save(self, path): Path(path).write_bytes(b"x" * int(os.environ["PICTURE_BYTES"]))
def make_picture(prompt):
    print("PROMPT", prompt)
    return Picture()
example.make_picture = make_picture
example.main()
`;
const FAKE_TORCH = `
from types import SimpleNamespace as N
inference_mode = lambda: lambda f: f
cuda = N(
    get_device_properties=lambda i: N(total_memory=${12_000 * MIB}),
    set_per_process_memory_fraction=lambda x: print("LIMIT", round(x * 12_000)),
    max_memory_reserved=lambda: 0,
)
`;
const FAKE_DIFFUSERS = `
import os
assert os.environ["HF_HUB_OFFLINE"] == "1"
Flux2KleinPipeline = None
`;

describe('FLUX.2 klein example', () => {
  let root: string;
  const at = (...p: string[]) => path.join(root, ...p);
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'flux-'));
    for (const d of ['weights/vae', 'work', 'out', 'bin', 'fakes']) fs.mkdirSync(at(d), { recursive: true });
    fs.writeFileSync(at('fakes/torch.py'), FAKE_TORCH);
    fs.writeFileSync(at('fakes/diffusers.py'), FAKE_DIFFUSERS);
    fs.writeFileSync(at('bin/nvidia-smi'), '#!/bin/sh\necho "$FREE_MIB"\n', { mode: 0o755 });
    fs.writeFileSync(at('files'), 'aa 4 model_index.json\nbb 5 vae/vae.safetensors\n');
    fs.writeFileSync(at('weights/model_index.json'), 'four');
    fs.writeFileSync(at('weights/vae/vae.safetensors'), 'five5');
  });

  // vitest removes the temp folders at the end, which one closed by a test would stop.
  afterEach(() => void spawnSync('chmod', ['-R', 'u+rwX', root]));

  function run(args: string[], env: Record<string, string> = {}) {
    const r = spawnSync('python3', ['-c', HARNESS, root, ...args], {
      cwd: at('out'),
      encoding: 'utf-8',
      env: {
        PATH: `${at('bin')}:${process.env.PATH}`,
        PYTHONPATH: at('fakes'),
        PYTHONDONTWRITEBYTECODE: '1',
        FREE_MIB: '11000',
        PICTURE_BYTES: '4000000',
        ...env,
      },
    });
    return { exit: r.status, stdout: r.stdout, stderr: r.stderr, out: fs.readdirSync(at('out')) };
  }

  it('makes picture.png from the words of --args, with PyTorch held below the free card memory', () => {
    const r = run(['a', 'red', 'fox']);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('PROMPT a red fox\n');
    expect(r.stdout).toContain('LIMIT 9700\n');
    expect(r).toMatchObject({ exit: 0, out: ['picture.png'] });
  });

  it('reads @<file> from the project', () => {
    fs.writeFileSync(at('work/prompt.txt'), 'a long prompt\n');
    expect(run(['@prompt.txt']).stdout).toContain('PROMPT a long prompt\n');
  });

  it.each<[string, () => unknown, string]>([
    ['is not there', () => fs.rmSync(at('weights'), { recursive: true }), 'weights is not there'],
    [
      'is empty',
      () => fs.readdirSync(at('weights')).forEach((f) => fs.rmSync(at('weights', f), { recursive: true })),
      'weights is empty',
    ],
    ['lacks a file', () => fs.rmSync(at('weights/model_index.json')), 'model_index.json is missing'],
    [
      'has part of a file',
      () => fs.truncateSync(at('weights/vae/vae.safetensors'), 3),
      'vae.safetensors is 3 bytes, not 5',
    ],
    [
      'has a file it may not read',
      () => fs.chmodSync(at('weights/model_index.json'), 0),
      "model_index.json can't be read",
    ],
    ['has a folder it may not read', () => fs.chmodSync(at('weights/vae'), 0), "vae.safetensors can't be read"],
  ])('stops with one line when the weights folder %s', (_, damage, line) => {
    damage();
    const r = run(['a fox']);
    expect(r.stderr).toMatch(/^No picture: .*\n$/);
    expect(r.stderr).toContain(line);
    expect(r).toMatchObject({ exit: 1, stdout: '', out: [] });
  });

  it.each([
    ['no arguments', []],
    ['a blank file', ['@prompt.txt']],
  ])('stops without a prompt, showing how to pass one: %s', (_, args) => {
    fs.writeFileSync(at('work/prompt.txt'), '\n');
    const r = run(args);
    expect(r.stderr).toMatch(/^No prompt\. Pass one with --args ".+", or --args @prompt\.txt .*\n$/);
    expect(r).toMatchObject({ exit: 1, out: [] });
  });

  it('stops before loading when too little card memory is free', () => {
    const r = run(['a fox'], { FREE_MIB: '9647' });
    expect(r.stderr).toBe('No picture: 9647 MiB of card memory is free and it needs 10500 MiB.\n');
    expect(r).toMatchObject({ exit: 1, stdout: '', out: [] });
  });

  it('ends with an error for a picture too big to come back', () => {
    const r = run(['a fox'], { PICTURE_BYTES: '4000001' });
    expect(r.stderr).toBe('No picture: it is 4000001 bytes, and at most 4000000 come back.\n');
    expect(r).toMatchObject({ exit: 1, out: ['.picture.png'] });
  });
});
