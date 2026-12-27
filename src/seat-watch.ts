/**
 * Seat watch: a seat may write its own hooks, settings and skills, and each
 * change to them becomes one line in a host-side log. Nothing is blocked.
 *
 * The watched names come from the provider's host contract (`watched`), plus the
 * few that any provider's runner reads. A seat is compared with the record of
 * what the host last saw there before a host write to those names
 * (`withSeatWatch`, so at every spawn) and once a minute while it runs
 * (`checkSeat`, from the host sweep). No seat can write the record or the log;
 * a seat reads the log only where SEAT_WATCH_LOG puts it in a folder it mounts.
 *
 * Without a record (none yet, or dropped because the host wrote while the seat's
 * provider was not watched), the next scan is a first scan: it reports what neither the
 * host nor the seat's template put there (`hostContent`). A new agent's template
 * is stamped without `withSeatWatch` for that reason.
 *
 * Every tree here is writable by the seat: it is read through an AnchoredDir,
 * links are recorded and never followed, and nothing but a regular file is opened.
 *
 * Not seen: a change made and undone between two scans, or made while a host
 * write runs; what a link points to; what the CLI's own files hold
 * (`cliOwnFiles`); settings folders deeper in the group folder; the container's
 * own home and temp folders.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { AnchoredDir } from './anchored-dir.js';
import { DATA_DIR, GROUPS_DIR, TIMEZONE } from './config.js';
import { envValue } from './env.js';
import { PERSONA_PREPEND_FILE } from './group-persona.js';
import { log } from './log.js';
import { getProviderHostContract, type ProviderHostContract } from './provider-contracts/index.js';
import { providerStateVolumePath } from './provider-contracts/realize.js';
import { NANOCLAW_EXTENSION_NS } from './templates/extension.js';
import { formatLocalStamp } from './timezone.js';
import type { AgentGroup } from './types.js';

type Seat = Pick<AgentGroup, 'id' | 'folder'>;

/** What stands at one watched path. Folders are not recorded, only what is in them. */
interface Entry {
  kind: 'file' | 'large file' | 'link' | 'special file' | 'folder not owned by root';
  hash: string;
  /** For a JSON file the watch list names, a hash of each setting, by its path in JSON: `["key"]` or `["key","subkey"]`. */
  settings: Map<string, string>;
}

interface Snapshot {
  entries: Map<string, Entry>;
  /** The paths the scan did not reach, or not fully, and why. */
  unreached: Map<string, string>;
}

const MAX_ENTRIES = 2000;
const MAX_BYTES = 32 * 1024 * 1024;
/** Each setting costs a hash and a place in the record, so a seat must not choose how many there are. */
const MAX_SETTINGS_BYTES = 64 * 1024;
/** The record holds the full path of every file, so a seat must not choose how long it is. */
const MAX_FOLDER_PATH = 1024;
const MAX_PATH = 160;
const MAX_SETTING = 40;
const MAX_SETTINGS = 10;

const GROUP_DIR = '/workspace/agent';
/** Read by any provider's runner: the standing instructions, and Bun's config file in its working directory. */
const RUNNER_GROUP_FILES = [PERSONA_PREPEND_FILE, 'bunfig.toml'];
/** The runner's working directory (container/Dockerfile), which Docker makes in the session folder, empty and root's. */
const RUNNER_CWD = 'group';

function digest(kind: string, content: string | Uint8Array): string {
  return createHash('sha256').update(`${kind}\0`).update(content).digest('hex');
}

/** Seat-chosen text for the log: a cap, and no character that could read as prose or start a line. */
function clean(text: string, max: number): string {
  const safe = text.replace(/[^A-Za-z0-9._/@:+-]/g, '?');
  return safe.length > max ? `${safe.slice(0, max)}...` : safe;
}

// ── scan ──

class Scan implements Snapshot {
  entries = new Map<string, Entry>();
  unreached = new Map<string, string>();
  private seen = 0;
  private bytes = 0;

  constructor(private readonly cliOwnFiles: readonly string[] = []) {}

  /** Record `names` (relative paths) of the folder `root`, shown to the reader as `shown`. */
  tree(root: string, shown: string, names: readonly string[]): void {
    const dir = AnchoredDir.open(root, []);
    if (!dir) return;
    try {
      for (const name of names) {
        const [first, ...rest] = name.split('/');
        this.visit(dir, first, `${shown}/${first}`, rest);
      }
    } finally {
      dir.close();
    }
  }

  /**
   * Record `name` in `dir`: only `rest` below it when given, else all of it.
   * `listed` when a folder listing named it. The limits hold back only those,
   * so a seat cannot fill a folder to hide a change to its settings.
   */
  private visit(dir: AnchoredDir, name: string, at: string, rest: string[], listed = false): void {
    try {
      const stat = dir.lstat(name);
      if (stat.isDirectory()) {
        const child = dir.openDir(name)!;
        try {
          if (rest.length > 0) this.visit(child, rest[0], `${at}/${rest[0]}`, rest.slice(1));
          else this.list(child, at);
        } finally {
          child.close();
        }
      } else if (stat.isSymbolicLink()) {
        this.add(at, 'link', dir.readlink(name));
      } else if (stat.isFile()) {
        // The file itself, not one in a folder a seat gave such a name.
        const own = this.cliOwnFiles.some((prefix) => at.startsWith(prefix) && !at.slice(prefix.length).includes('/'));
        if (!own) this.file(dir, name, at, listed);
      } else {
        this.add(at, 'special file', '');
      }
    } catch (err) {
      if (!listed && (err as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.unreached.set(at, 'could not be read');
    }
  }

  private list(dir: AnchoredDir, at: string): void {
    if (at.length > MAX_FOLDER_PATH) {
      this.unreached.set(at, 'path too long');
      return;
    }
    for (const name of dir.entries()) {
      if (this.seen === MAX_ENTRIES) {
        this.unreached.set(at, `more than ${MAX_ENTRIES} files and folders`);
        return;
      }
      this.seen++;
      this.visit(dir, name, `${at}/${name}`, [], true);
    }
  }

  private file(dir: AnchoredDir, name: string, at: string, listed: boolean): void {
    const fd = dir.openReadFd(name);
    try {
      const { size } = fs.fstatSync(fd);
      if ((listed ? this.bytes : 0) + size > MAX_BYTES) {
        this.unreached.set(at, `more than ${MAX_BYTES / 1024 / 1024} MB`);
        return;
      }
      this.bytes += size;
      const buffer = Buffer.alloc(size);
      const content = buffer.subarray(0, fs.readSync(fd, buffer, 0, size, 0));
      if (listed || !name.endsWith('.json')) return this.add(at, 'file', content);
      if (size > MAX_SETTINGS_BYTES) return this.add(at, 'large file', content);
      const settings = jsonSettings(content.toString('utf-8'));
      // An empty object sets nothing: the CLI writes one as its cache of server-managed settings at every start.
      if (settings?.size !== 0) this.add(at, 'file', content, settings);
    } finally {
      fs.closeSync(fd);
    }
  }

  add(at: string, kind: Entry['kind'], content: string | Uint8Array, settings = new Map<string, string>()): void {
    // By its settings where it has any, so a rewrite that only moves them around is no change.
    const compared = settings.size > 0 ? JSON.stringify([...settings].sort()) : content;
    this.entries.set(at, { kind, hash: digest(kind, compared), settings });
  }

  /** The runner's working directory of every session: anything in it, or a folder that is not the one Docker made. */
  workingDirectories(sessionsRoot: string): void {
    if (!fs.existsSync(sessionsRoot)) return;
    for (const session of fs.readdirSync(sessionsRoot)) {
      // The group's own state, such as .claude-shared.
      if (session.startsWith('.')) continue;
      const root = path.join(sessionsRoot, session);
      const shown = `${session}:/workspace`;
      this.tree(root, shown, [RUNNER_CWD]);
      const stat = fs.lstatSync(path.join(root, RUNNER_CWD), { throwIfNoEntry: false });
      if (stat?.isDirectory() && stat.uid !== 0) this.add(`${shown}/${RUNNER_CWD}`, 'folder not owned by root', '');
    }
  }
}

/** Undefined when the text is not JSON. */
function jsonSettings(text: string): Map<string, string> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const settings = new Map<string, string>();
  for (const [key, value] of Object.entries(parsed ?? {})) {
    const children = typeof value === 'object' ? Object.entries((value ?? {}) as object) : [];
    if (children.length === 0) settings.set(JSON.stringify([key]), digest('', JSON.stringify(value)));
    for (const [child, inner] of children) {
      settings.set(JSON.stringify([key, child]), digest('', JSON.stringify(inner)));
    }
  }
  return settings;
}

function scanSeat(seat: Seat, contract: ProviderHostContract): Snapshot {
  const volumes = new Map(contract.stateVolumes.map((volume) => [volume.id, volume]));
  const watched = contract.watched!;
  const { containerPath } = volumes.get(watched.volumeId)!;
  const scan = new Scan(watched.cliOwnFiles.map((prefix) => `${containerPath}/${prefix}`));
  scan.tree(providerStateVolumePath(volumes.get(watched.volumeId)!, seat.id), containerPath, watched.volumePaths);
  scan.tree(path.join(GROUPS_DIR, seat.folder), GROUP_DIR, [...watched.groupPaths, ...RUNNER_GROUP_FILES]);
  scan.workingDirectories(path.join(DATA_DIR, 'v2-sessions', seat.id));
  return scan;
}

/**
 * What the host and the seat's template put in the watched set, for the first
 * scan of a seat: the links to the shared skills, the files the contract
 * creates, and the stamped template's skills and standing instructions.
 */
function hostContent(seat: Seat, contract: ProviderHostContract, now: Snapshot): Snapshot {
  const scan = new Scan();
  const home = contract.stateVolumes.find((volume) => volume.id === contract.watched!.volumeId)!.containerPath;
  for (const at of now.entries.keys()) scan.add(at, 'link', `/app/skills/${path.posix.basename(at)}`);
  for (const file of contract.files) {
    if (file.prepare.operation !== 'create-if-missing') continue;
    scan.add(`${home}/${file.relativePath}`, 'file', file.prepare.content, jsonSettings(file.prepare.content));
  }
  // The stamped copy is read-only to the seat (container-runner.ts, buildMounts).
  const plugins = path.join(GROUPS_DIR, seat.folder, 'plugins');
  for (const plugin of fs.existsSync(plugins) ? fs.readdirSync(plugins) : []) {
    scan.tree(path.join(plugins, plugin), home, ['skills']);
    const persona = path.join(plugins, plugin, NANOCLAW_EXTENSION_NS, 'context', 'instructions.md');
    if (!fs.existsSync(persona)) continue;
    scan.add(`${GROUP_DIR}/${PERSONA_PREPEND_FILE}`, 'file', `${fs.readFileSync(persona, 'utf-8').trimEnd()}\n`);
  }
  return scan;
}

// ── compare ──

function describeSettings(was: Entry | undefined, is: Entry | undefined): string {
  const before = was?.settings ?? new Map<string, string>();
  const now = is?.settings ?? new Map<string, string>();
  const names = [...new Set([...before.keys(), ...now.keys()])]
    .filter((name) => before.get(name) !== now.get(name))
    .map(
      (name) =>
        `${!before.has(name) ? '+' : !now.has(name) ? '-' : '~'}${clean((JSON.parse(name) as string[]).join('.'), MAX_SETTING)}`,
    );
  if (names.length === 0) return '';
  const more = names.length > MAX_SETTINGS ? ` and ${names.length - MAX_SETTINGS} more` : '';
  return `: ${names.slice(0, MAX_SETTINGS).join(' ')}${more}`;
}

/** One line per difference, in path order. On a seat's first scan, `before` is what the host put there. */
function describeChanges(before: Snapshot, now: Snapshot, firstScan = false): string[] {
  const lines: string[] = [];
  for (const at of [...new Set([...before.entries.keys(), ...now.entries.keys()])].sort()) {
    const was = before.entries.get(at);
    const is = now.entries.get(at);
    if (was?.hash === is?.hash || (!is && (firstScan || isUnreached(now, at)))) continue;
    const what = firstScan ? 'already there' : !was ? 'added' : !is ? 'removed' : 'changed';
    const detail = is && is.kind !== 'file' ? ` (${is.kind})` : describeSettings(was, is);
    lines.push(`${clean(at, MAX_PATH)} ${what}${detail}`);
  }
  for (const [at, why] of now.unreached) {
    if (!before.unreached.has(at)) lines.push(`${clean(at, MAX_PATH)} not fully scanned: ${why}`);
  }
  return lines;
}

// ── record and log ──

function readRecord(file: string): Snapshot | undefined {
  if (!fs.existsSync(file)) return undefined;
  const { entries, unreached } = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
    entries: Array<[string, Omit<Entry, 'settings'> & { settings: Array<[string, string]> }]>;
    unreached: Array<[string, string]>;
  };
  return {
    entries: new Map(entries.map(([at, entry]) => [at, { ...entry, settings: new Map(entry.settings) }])),
    unreached: new Map(unreached),
  };
}

function recordText({ entries, unreached }: Snapshot): string {
  return JSON.stringify({
    entries: [...entries].map(([at, entry]) => [at, { ...entry, settings: [...entry.settings] }]),
    unreached: [...unreached],
  });
}

function recordFile(seat: Seat): string {
  return path.join(DATA_DIR, 'seat-watch', 'records', `${seat.id}.json`);
}

/** SEAT_WATCH_LOG in `.env` names a file in a folder some seat mounts read-only; unset, no seat sees the log. */
function appendLines(seat: Seat, lines: readonly string[]): void {
  const file = envValue('SEAT_WATCH_LOG') ?? path.join(DATA_DIR, 'seat-watch', 'changes.log');
  const stamp = formatLocalStamp(new Date(), TIMEZONE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, lines.map((line) => `${stamp} ${seat.folder} ${line}\n`).join(''));
}

/** Records whose last scan failed, so a lasting failure is said once. */
const failing = new Set<string>();

/** Whether `at` is, or lies below, a path a scan did not reach. */
function isUnreached(scan: Snapshot, at: string): boolean {
  return [...scan.unreached.keys()].some((missed) => at === missed || at.startsWith(`${missed}/`));
}

/** Report what changed since the record and update it; after a host write, only update it. */
function scanAndRecord(seat: Seat, contract: ProviderHostContract, hostWrote: boolean): void {
  const file = recordFile(seat);
  // The failed scan before the write reported nothing, so recording now would hide what the seat changed.
  if (hostWrote && failing.has(file)) return;
  try {
    const now = scanSeat(seat, contract);
    const record = readRecord(file);
    // Where this scan did not reach, what was last seen stands: a named file always, what is in a folder up to a
    // limit, or a seat that keeps renaming the files of a filled folder would grow the record without end.
    for (const [at, entry] of record?.entries ?? []) {
      if (now.entries.has(at) || !isUnreached(now, at)) continue;
      if (now.unreached.has(at) || now.entries.size < 2 * MAX_ENTRIES) now.entries.set(at, entry);
    }
    if (hostWrote) {
      // Where the scan before the write did not reach, a difference may be the seat's: the next scan reports it.
      for (const at of [...now.entries.keys()].filter((name) => isUnreached(record!, name))) {
        const last = record!.entries.get(at);
        if (last) now.entries.set(at, last);
        else now.entries.delete(at);
      }
      now.unreached = record!.unreached;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, recordText(now), { flush: true });
    // Between the write and the rename: no line for a change that would not be recorded, and a line that
    // could not be written is found again at the next scan.
    if (!hostWrote) {
      appendLines(seat, describeChanges(record ?? hostContent(seat, contract, now), now, record === undefined));
    }
    fs.renameSync(`${file}.tmp`, file);
    failing.delete(file);
  } catch (err) {
    if (failing.has(file)) return;
    failing.add(file);
    log.error('Seat watch: scan failed', { seat: seat.folder, record: file, err });
    try {
      appendLines(seat, ["scan failed; the host's own log says why"]);
    } catch (logErr) {
      log.error('Seat watch: log not written', { err: logErr });
    }
  }
}

/** The last piece of work per seat: a scan that ran during a host write would report it as a change. */
const queues = new Map<string, Promise<unknown>>();

function oneAtATime<T>(seat: Seat, work: () => T | Promise<T>): Promise<T> {
  const turn = (queues.get(seat.id) ?? Promise.resolve()).then(work);
  queues.set(
    seat.id,
    turn.catch(() => {}),
  );
  return turn;
}

/** Report what changed in a seat's watched files since the last scan. */
export async function checkSeat(seat: Seat, provider: string): Promise<void> {
  const contract = getProviderHostContract(provider);
  if (contract?.watched) await oneAtATime(seat, () => scanAndRecord(seat, contract, false));
}

/**
 * Run a host write into a seat's watched files: what the seat changed before it
 * is reported, what the write changes is not. Never nest two for one seat; the
 * inner one waits for the outer.
 */
export async function withSeatWatch<T>(seat: Seat, provider: string, write: () => Promise<T>): Promise<T> {
  const contract = getProviderHostContract(provider);
  if (!contract?.watched) {
    // The host writes there for such a provider too, so what the record holds is no longer what the seat left.
    await oneAtATime(seat, () => fs.rmSync(recordFile(seat), { force: true })).catch((err) =>
      log.error('Seat watch: old record not removed', { seat: seat.folder, err }),
    );
    return write();
  }
  return oneAtATime(seat, async () => {
    scanAndRecord(seat, contract, false);
    try {
      return await write();
    } finally {
      scanAndRecord(seat, contract, true);
    }
  });
}
