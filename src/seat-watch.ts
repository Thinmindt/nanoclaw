/**
 * Seat watch: a seat may write its own hooks, settings and skills, and each
 * change to them becomes one line in a host-side log. Nothing is blocked.
 *
 * The watched names come from the provider's host contract (`watched`), plus the
 * few that any provider's runner reads. A seat is compared with the record of
 * what stood there last before and after a host write to those names
 * (`withSeatWatch`, so at every spawn) and once a minute while it runs
 * (`checkSeat`, from the host sweep). A change is the host's only where the
 * write itself noted it (host-writes.ts); any other is the seat's, also one
 * made while the write ran. No seat can write the record or the log;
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
 * Not seen: a change made and undone between two scans, or replaced by a host
 * write that did not read it; what a link points to; what the CLI's own files hold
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
import { isNotingHostWrites, noteHostWritesIn, type HostWrite, type Standing } from './host-writes.js';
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
      const entry = fileEntry(at, content, !listed);
      if (entry) this.entries.set(at, entry);
    } finally {
      fs.closeSync(fd);
    }
  }

  add(at: string, kind: Entry['kind'], content: string | Uint8Array): void {
    this.entries.set(at, entryOf(kind, content));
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

function entryOf(kind: Entry['kind'], content: string | Uint8Array, settings = new Map<string, string>()): Entry {
  // By its settings where it has any, so a rewrite that only moves them around is no change.
  const compared = settings.size > 0 ? JSON.stringify([...settings].sort()) : content;
  return { kind, hash: digest(kind, compared), settings };
}

/** `named` when the watch list names the file itself, not a folder above it. Undefined for one that sets nothing. */
function fileEntry(at: string, content: Uint8Array, named: boolean): Entry | undefined {
  if (!named || !at.endsWith('.json')) return entryOf('file', content);
  if (content.length > MAX_SETTINGS_BYTES) return entryOf('large file', content);
  const settings = jsonSettings(Buffer.from(content).toString('utf-8'));
  // The CLI writes an empty object as its cache of server-managed settings at every start.
  return settings?.size === 0 ? undefined : entryOf('file', content, settings);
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

interface WatchedRoot {
  hostPath: string;
  shown: string;
  names: readonly string[];
}

function watchedRoots(seat: Seat, contract: ProviderHostContract): WatchedRoot[] {
  const { volumeId, volumePaths, groupPaths } = contract.watched!;
  const volume = contract.stateVolumes.find(({ id }) => id === volumeId)!;
  return [
    { hostPath: providerStateVolumePath(volume, seat.id), shown: volume.containerPath, names: volumePaths },
    {
      hostPath: path.resolve(GROUPS_DIR, seat.folder),
      shown: GROUP_DIR,
      names: [...groupPaths, ...RUNNER_GROUP_FILES],
    },
  ];
}

function scanSeat(seat: Seat, contract: ProviderHostContract): Snapshot {
  const roots = watchedRoots(seat, contract);
  const scan = new Scan(contract.watched!.cliOwnFiles.map((prefix) => `${roots[0].shown}/${prefix}`));
  for (const { hostPath, shown, names } of roots) scan.tree(hostPath, shown, names);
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
    const at = `${home}/${file.relativePath}`;
    scan.entries.set(at, fileEntry(at, Buffer.from(file.prepare.content), true)!);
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

function describeChange(at: string, what: string, was: Entry | undefined, is: Entry | undefined): string {
  const detail = is && is.kind !== 'file' ? ` (${is.kind})` : describeSettings(was, is);
  return `${clean(at, MAX_PATH)} ${what}${detail}`;
}

function changeKind(was: Entry | undefined, is: Entry | undefined): string {
  return !was ? 'added' : !is ? 'removed' : 'changed';
}

/** One line per difference, in path order. On a seat's first scan, `before` is what the host put there. */
function describeChanges(before: Snapshot, now: Snapshot, firstScan = false): string[] {
  const lines: string[] = [];
  for (const at of [...new Set([...before.entries.keys(), ...now.entries.keys()])].sort()) {
    const was = before.entries.get(at);
    const is = now.entries.get(at);
    if (was?.hash === is?.hash || (!is && (firstScan || isUnreached(now, at)))) continue;
    lines.push(describeChange(at, firstScan ? 'already there' : changeKind(was, is), was, is));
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

/** Run a step of the watch. A failure is said once, and never reaches the host write or the sweep. */
function guarded(seat: Seat, step: (record: string) => void): void {
  const file = recordFile(seat);
  try {
    step(file);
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

function saveRecord(file: string, snapshot: Snapshot): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, recordText(snapshot), { flush: true });
  fs.renameSync(`${file}.tmp`, file);
}

function standingEntry(at: string, standing: Standing, named: boolean): Entry | undefined {
  if (!standing) return undefined;
  return 'link' in standing ? entryOf('link', standing.link) : fileEntry(at, standing.file, named);
}

/**
 * Carry the record over a host write, step by step: where the host found
 * something else than the record holds, the seat put it there since the scan,
 * and it is reported; what the host left becomes the record.
 */
function recordHostWrites(seat: Seat, contract: ProviderHostContract, writes: readonly HostWrite[]): void {
  guarded(seat, (file) => {
    const record = readRecord(file);
    if (!record) return; // the next scan is a first scan, which knows what the host puts there
    const { entries } = record;
    const reported = new Map<string, Entry | undefined>();
    const lines: string[] = [];
    const roots = watchedRoots(seat, contract);
    for (const { path: hostPath, was, is } of writes) {
      const root = roots.find((candidate) => hostPath.startsWith(`${candidate.hostPath}/`));
      if (!root) continue;
      const relative = hostPath.slice(root.hostPath.length + 1);
      if (!root.names.some((name) => `${relative}/`.startsWith(`${name}/`) || name.startsWith(`${relative}/`)))
        continue;
      const at = `${root.shown}/${relative}`;
      const named = root.names.includes(relative);
      const last = entries.get(at);
      if (was === 'unread') {
        for (const below of [...entries.keys()]) if (below.startsWith(`${at}/`)) entries.delete(below);
      } else {
        const found = standingEntry(at, was, named);
        if (found?.hash !== last?.hash) {
          lines.push(describeChange(at, changeKind(last, found), last, found));
          if (!reported.has(at)) reported.set(at, last);
        }
      }
      const left = standingEntry(at, is, named);
      if (left) entries.set(at, left);
      else entries.delete(at);
    }
    try {
      appendLines(seat, lines);
    } catch (err) {
      // Not said, so the next scan has to find it again.
      for (const [at, last] of reported) {
        if (last) entries.set(at, last);
        else entries.delete(at);
      }
      saveRecord(file, record);
      throw err;
    }
    saveRecord(file, record);
  });
}

/** Report what changed since the record and update it. */
function scanAndRecord(seat: Seat, contract: ProviderHostContract): void {
  guarded(seat, (file) => {
    const now = scanSeat(seat, contract);
    const record = readRecord(file);
    // Where this scan did not reach, what was last seen stands: a named file always, what is in a folder up to a
    // limit, or a seat that keeps renaming the files of a filled folder would grow the record without end.
    for (const [at, entry] of record?.entries ?? []) {
      if (now.entries.has(at) || !isUnreached(now, at)) continue;
      if (now.unreached.has(at) || now.entries.size < 2 * MAX_ENTRIES) now.entries.set(at, entry);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, recordText(now), { flush: true });
    // Between the write and the rename: no line for a change that would not be recorded, and a line that
    // could not be written is found again at the next scan.
    appendLines(seat, describeChanges(record ?? hostContent(seat, contract, now), now, record === undefined));
    fs.renameSync(`${file}.tmp`, file);
  });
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
  if (contract?.watched) await oneAtATime(seat, () => scanAndRecord(seat, contract));
}

/**
 * Run a host write into a seat's watched files. What the seat changed before it
 * or meanwhile is reported, what the write notes (`noteHostWrite`) is not. A
 * write inside another one for the same seat is part of it.
 */
export async function withSeatWatch<T>(seat: Seat, provider: string, write: () => Promise<T>): Promise<T> {
  if (isNotingHostWrites(seat.id)) return write();
  const contract = getProviderHostContract(provider);
  if (!contract?.watched) {
    // The host writes there for such a provider too, so what the record holds is no longer what the seat left.
    await oneAtATime(seat, () => fs.rmSync(recordFile(seat), { force: true })).catch((err) =>
      log.error('Seat watch: old record not removed', { seat: seat.folder, err }),
    );
    return write();
  }
  return oneAtATime(seat, async () => {
    const writes: HostWrite[] = [];
    scanAndRecord(seat, contract);
    try {
      return await noteHostWritesIn(seat.id, writes, write);
    } finally {
      recordHostWrites(seat, contract, writes);
      scanAndRecord(seat, contract);
    }
  });
}
