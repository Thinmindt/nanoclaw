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
 * What a scan did not reach is forgotten. When it is reached again, the record
 * says nothing about it, so what neither the host nor the seat's template put
 * there (`hostContent`) is reported as "already there". Without a record (none
 * yet, or dropped because the host wrote while the seat's provider was not
 * watched) that goes for all of it, so a new agent's template is stamped
 * without `withSeatWatch`.
 *
 * Every tree here is writable by the seat: it is read through an AnchoredDir,
 * links are recorded and never followed, and nothing but a regular file is opened.
 * The seat also chooses how much is there, so each scan has one `Budget`. What it
 * did not reach is named on one line, repeated while it lasts.
 *
 * Not seen: a change made and undone between two scans, or while its place was
 * not reached, or replaced by a host write that did not read it; what a link
 * points to; what the CLI's own files hold (`cliOwnFiles`); settings folders
 * deeper in the group folder, and a `.env` in it; the container's own home and
 * temp folders.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { AnchoredDir } from './anchored-dir.js';
import { DATA_DIR, GROUPS_DIR, TIMEZONE } from './config.js';
import { envValue } from './env.js';
import { PERSONA_PREPEND_FILE } from './group-persona.js';
import { isNotingHostWrites, MAX_NAMED_BYTES, noteHostWritesIn, type HostWrite, type Standing } from './host-writes.js';
import { log } from './log.js';
import { CLAUDE_HOOK_EVENTS } from './provider-contracts/claude-hook-events.js';
import { getProviderHostContract, type ProviderHostContract } from './provider-contracts/index.js';
import { providerStateVolumePath } from './provider-contracts/realize.js';
import { NANOCLAW_EXTENSION_NS } from './templates/extension.js';
import { formatLocalStamp } from './timezone.js';
import type { AgentGroup } from './types.js';

type Seat = Pick<AgentGroup, 'id' | 'folder'>;

/** What stands at one watched path. Folders are not recorded, only what is in them. */
interface Entry {
  kind: 'file' | 'settings not listed' | 'large file' | 'link' | 'special file' | 'folder not owned by root';
  hash: string;
  /**
   * For a JSON file the watch list names, a hash of each setting, by its path in JSON: `["key"]` or
   * `["key","subkey"]`. While they cannot be listed, those last listed, so the next list is compared with them.
   */
  settings: Map<string, string>;
}

interface Snapshot {
  entries: Map<string, Entry>;
  /** The paths the scan did not reach, or not fully, and why. */
  unreached: Map<string, string>;
  /** When the log last named `unreached`, in milliseconds. */
  saidAt?: number;
  /** The files on the watch list that the host made whole, as it made them; no template need hold them. */
  hostMade?: Map<string, Entry>;
}

const MAX_NAMES = 2000;
const MAX_MEGABYTES = 8;
/** Of record text: each name costs its path and about this much beside it. */
const MAX_TEXT = 512 * 1024;
const TEXT_PER_NAME = 130;
const MAX_DEPTH = 16;
const MAX_MILLISECONDS = 1000;
/** A folder this small costs no more to list than its names do. It keeps its size when it is emptied. */
const SMALL_FOLDER = 4096;
/** Each setting costs a hash and a place in the record, so both the file and its place there have this limit. */
const MAX_SETTINGS_BYTES = 64 * 1024;
/** Beside its name as the record holds it: the hash, and what JSON puts around the two. */
const TEXT_PER_SETTING = 70;
const MAX_PATH = 160;
const MAX_SETTING = 40;
const MAX_SETTINGS = 10;
const HOOK_SETTINGS = new Set(CLAUDE_HOOK_EVENTS.map((event) => JSON.stringify(['hooks', event])));
const MAX_PLACES = 10;
const HOUR = 60 * 60 * 1000;

const GROUP_DIR = '/workspace/agent';
/** Read by any provider's runner: the standing instructions, and Bun's config file in its working directory. */
const RUNNER_GROUP_FILES = [PERSONA_PREPEND_FILE, 'bunfig.toml'];
/** The runner's working directory (container/Dockerfile), which Docker makes in the session folder, empty and root's. */
const RUNNER_CWD = 'group';
/** How the log shows the folder that holds the sessions. */
const SESSIONS = 'sessions';

function digest(kind: string, content: string | Uint8Array): string {
  return createHash('sha256').update(`${kind}\0`).update(content).digest('hex');
}

/** Seat-chosen text for the log: a cap, and no character that could read as prose or start a line. */
function clean(text: string, max: number): string {
  const safe = text.replace(/[^A-Za-z0-9._/@:+-]/g, '?');
  return safe.length > max ? `${safe.slice(0, max)}...` : safe;
}

// ── scan ──

/** Its message is the reason the log gives. */
class OverBudget extends Error {}

/** What one scan may spend on what folder listings find. Taken before each step, so a step it cannot pay for is not done. */
class Budget {
  private names = 0;
  private bytes = 0;
  private text = 0;
  private readonly start = performance.now();

  /** Also for a name that then cannot be read. */
  name(at: string): void {
    this.text += Buffer.byteLength(JSON.stringify(at)) + TEXT_PER_NAME;
    if (++this.names > MAX_NAMES) throw new OverBudget(`more than ${MAX_NAMES} files and folders`);
    if (this.text > MAX_TEXT) throw new OverBudget('names too long');
    if (performance.now() - this.start > MAX_MILLISECONDS) throw new OverBudget('out of time');
  }

  read(bytes: number): void {
    if (this.bytes + bytes > MAX_MEGABYTES * 1024 * 1024) throw new OverBudget(`more than ${MAX_MEGABYTES} MB`);
    this.bytes += bytes;
  }
}

class Scan implements Snapshot {
  entries = new Map<string, Entry>();
  unreached = new Map<string, string>();
  private readonly budget = new Budget();

  constructor(private readonly cliOwnFiles: readonly string[] = []) {}

  /** Record `names` (relative paths) of the folder `root`, shown to the reader as `shown`. */
  tree(root: string, shown: string, names: readonly string[]): void {
    let dir: AnchoredDir | null;
    try {
      dir = AnchoredDir.open(root, []);
    } catch {
      this.unreached.set(shown, 'could not be read');
      return;
    }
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
   * `depth` is 0 for a name on the watch list, more for one a folder listing
   * found. The budget holds back only those, so a seat cannot fill a folder to
   * hide a change to its settings.
   */
  private visit(dir: AnchoredDir, name: string, at: string, rest: string[], depth = 0): void {
    const listed = depth > 0;
    try {
      const stat = dir.lstat(name);
      if (stat.isDirectory()) {
        const child = dir.openDir(name)!;
        try {
          if (rest.length > 0) this.visit(child, rest[0], `${at}/${rest[0]}`, rest.slice(1));
          else this.list(child, at, stat.size, depth + 1);
        } finally {
          child.close();
        }
      } else if (stat.isSymbolicLink()) {
        if (listed) this.budget.read(stat.size);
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
      this.unreached.set(at, err instanceof OverBudget ? err.message : 'could not be read');
    }
  }

  /** Throws OverBudget where it stops, so the folder counts as not reached and its caller goes on. */
  private list(dir: AnchoredDir, at: string, size: number, depth: number): void {
    if (depth > MAX_DEPTH) throw new OverBudget(`more than ${MAX_DEPTH} folders deep`);
    this.budget.read(Math.max(0, size - SMALL_FOLDER));
    for (const name of dir.names()) {
      this.budget.name(`${at}/${name}`);
      this.visit(dir, name, `${at}/${name}`, [], depth);
    }
  }

  private file(dir: AnchoredDir, name: string, at: string, listed: boolean): void {
    const fd = dir.openReadFd(name);
    try {
      const { size, ctimeMs } = fs.fstatSync(fd);
      if (listed) this.budget.read(size);
      // A seat can set back the time a file was modified, but not this one.
      else if (size > MAX_NAMED_BYTES) return void this.entries.set(at, largeEntry({ size, ctimeMs }));
      // No more than was paid for, however much the file has grown since.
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
      const shown = `${SESSIONS}/${session}:/workspace`;
      try {
        this.budget.name(`${shown}/${RUNNER_CWD}`);
      } catch (err) {
        this.unreached.set(SESSIONS, (err as OverBudget).message);
        return;
      }
      this.workingDirectory(path.join(sessionsRoot, session), shown);
    }
  }

  private workingDirectory(root: string, shown: string): void {
    const at = `${shown}/${RUNNER_CWD}`;
    try {
      const dir = AnchoredDir.open(root, [])!;
      try {
        const stat = dir.lstat(RUNNER_CWD);
        this.visit(dir, RUNNER_CWD, at, [], 1);
        if (stat.isDirectory() && stat.uid !== 0) this.add(at, 'folder not owned by root', '');
      } finally {
        dir.close();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.unreached.set(at, 'could not be read');
    }
  }
}

function entryOf(kind: Entry['kind'], content: string | Uint8Array, settings = new Map<string, string>()): Entry {
  // By its settings where it has any, so a rewrite that only moves them around is no change.
  const compared = settings.size > 0 ? JSON.stringify([...settings].sort()) : content;
  return { kind, hash: digest(kind, compared), settings };
}

function largeEntry({ size, ctimeMs }: { size: number; ctimeMs: number }): Entry {
  return entryOf('large file', `${size} ${ctimeMs}`);
}

/** `named` when the watch list names the file itself, not a folder above it. Undefined for one that sets nothing. */
function fileEntry(at: string, content: Uint8Array, named: boolean): Entry | undefined {
  if (!named || !at.endsWith('.json')) return entryOf('file', content);
  const settings = jsonSettings(content);
  if (!settings) return entryOf('settings not listed', content);
  // The CLI writes an empty object as its cache of server-managed settings at every start.
  return settings.size === 0 ? undefined : entryOf('file', content, settings);
}

/** Undefined where they cannot be listed: too large, not a JSON object, nested too deep, or too many names. */
function jsonSettings(content: Uint8Array): Map<string, string> | undefined {
  if (content.length > MAX_SETTINGS_BYTES) return undefined;
  const settings = new Map<string, string>();
  let left = MAX_SETTINGS_BYTES;
  const add = (names: string[], value: unknown): boolean => {
    const name = JSON.stringify(names);
    left -= Buffer.byteLength(JSON.stringify(name)) + TEXT_PER_SETTING;
    if (left >= 0) settings.set(name, digest('', JSON.stringify(value)));
    return left >= 0;
  };
  try {
    const parsed: unknown = JSON.parse(Buffer.from(content).toString('utf-8'));
    if (!isObject(parsed)) return undefined;
    for (const [key, value] of Object.entries(parsed)) {
      const children = isObject(value) ? Object.entries(value) : [];
      if (children.length === 0 && !add([key], value)) return undefined;
      for (const [child, inner] of children) if (!add([key, child], inner)) return undefined;
    }
  } catch {
    // Not JSON, or nested deeper than JSON.parse and JSON.stringify can go.
    return undefined;
  }
  return settings;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  // What the watch itself looks for comes first, so what a seat put in its folders cannot push it off the line.
  const own = new Set(roots.flatMap(({ shown, names }) => [shown, ...names.map((name) => `${shown}/${name}`)]));
  scan.unreached = new Map([...scan.unreached].sort(([a], [b]) => Number(own.has(b)) - Number(own.has(a))));
  return scan;
}

/**
 * What the host and the seat's template put at a watched path the record says
 * nothing about: the links to the shared skills, the files the contract
 * creates, the stamped template's skills and standing instructions, and what
 * the host made whole. Read when it is first asked for.
 */
function hostContent(seat: Seat, contract: ProviderHostContract, record: Snapshot | undefined): HostContent {
  const home = watchedRoots(seat, contract)[0].shown;
  let made: Map<string, Entry> | undefined;
  return (at) => {
    made ??= new Map([...(record?.hostMade ?? []), ...templateContent(seat, contract, home)]);
    const skill = path.posix.basename(at);
    return made.get(at) ?? (at === `${home}/skills/${skill}` ? entryOf('link', `/app/skills/${skill}`) : undefined);
  };
}

type HostContent = (at: string) => Entry | undefined;

function templateContent(seat: Seat, contract: ProviderHostContract, home: string): Map<string, Entry> {
  const scan = new Scan();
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
  return scan.entries;
}

// ── compare ──

function describeSettings(was: Entry | undefined, is: Entry | undefined): string {
  const before = was?.settings ?? new Map<string, string>();
  const now = is?.settings ?? new Map<string, string>();
  const names = [...new Set([...before.keys(), ...now.keys()])].filter((name) => before.get(name) !== now.get(name));
  // The hooks the CLI runs come first and are never cut. Hook names a seat makes up are only counted.
  const hooks = names.filter((name) => HOOK_SETTINGS.has(name));
  const others = names.filter((name) => !name.startsWith('["hooks",'));
  const shown = [...hooks, ...others.slice(0, Math.max(0, MAX_SETTINGS - hooks.length))];
  const described = shown.map(
    (name) =>
      `${!before.has(name) ? '+' : !now.has(name) ? '-' : '~'}${clean((JSON.parse(name) as string[]).join('.'), MAX_SETTING)}`,
  );
  if (names.length > shown.length) described.push(`and ${names.length - shown.length} more`);
  return described.length > 0 ? `: ${described.join(' ')}` : '';
}

function describeChange(at: string, what: string, was: Entry | undefined, is: Entry | undefined): string {
  const noted = is?.kind === 'large file' && at.endsWith('.json') ? 'large file, settings not listed' : is?.kind;
  const detail = is && is.kind !== 'file' ? ` (${noted})` : describeSettings(was, is);
  return `${clean(at, MAX_PATH)} ${what}${detail}`;
}

/** The line for one path that is not as the record has it, if any. The record is undefined before the first scan. */
function describeDifference(
  record: Snapshot | undefined,
  at: string,
  is: Entry | undefined,
  host: HostContent,
): string | undefined {
  const was = record?.entries.get(at);
  if (is && !was && (!record || isUnreached(record, at))) {
    const own = host(at);
    return own?.hash === is.hash ? undefined : describeChange(at, 'already there', own, is);
  }
  if (was?.hash === is?.hash) return undefined;
  return describeChange(at, !was ? 'added' : !is ? 'removed' : 'changed', was, is);
}

/** One line per difference, in path order. */
function describeChanges(record: Snapshot | undefined, now: Snapshot, host: HostContent): string[] {
  return [...new Set([...(record?.entries.keys() ?? []), ...now.entries.keys()])]
    .sort()
    .filter((at) => now.entries.has(at) || !isUnreached(now, at))
    .map((at) => describeDifference(record, at, now.entries.get(at), host))
    .filter((line) => line !== undefined);
}

/** Settings that cannot be listed now, but could before: keep those, so the next list names what is new in it. */
function keepSettings(entry: Entry, last: Entry | undefined): Entry {
  const listed = entry.kind !== 'settings not listed' && entry.kind !== 'large file';
  return listed || !last ? entry : { ...entry, settings: last.settings };
}

/** The line on what the scan did not reach: when that changes, hourly while it lasts, and once when it is over. */
function describeUnreached(before: Snapshot | undefined, now: Snapshot, time: number): string[] {
  const { unreached } = now;
  const last = before?.unreached ?? new Map<string, string>();
  if (unreached.size === 0) return last.size > 0 ? ['fully scanned again'] : [];
  const same = unreached.size === last.size && [...unreached.keys()].every((at) => last.has(at));
  if (same && time - before!.saidAt! < HOUR) {
    now.saidAt = before!.saidAt;
    return [];
  }
  now.saidAt = time;
  const places = [...unreached].map(([at, why]) => `${clean(at, MAX_PATH)} (${why})`);
  const more = places.length > MAX_PLACES ? ` and ${places.length - MAX_PLACES} more` : '';
  return [`not fully scanned: ${places.slice(0, MAX_PLACES).join(', ')}${more}`];
}

// ── record and log ──

type EntryRows = Array<[string, Omit<Entry, 'settings'> & { settings: Array<[string, string]> }]>;

function toRows(entries: Map<string, Entry>): EntryRows {
  return [...entries].map(([at, entry]) => [at, { ...entry, settings: [...entry.settings] }]);
}

function fromRows(rows: EntryRows): Map<string, Entry> {
  return new Map(rows.map(([at, entry]) => [at, { ...entry, settings: new Map(entry.settings) }]));
}

/** Undefined when there is none, or none that can be read: the next scan is then a first scan. */
function readRecord(file: string): Snapshot | undefined {
  try {
    const { entries, unreached, saidAt, hostMade } = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
      entries: EntryRows;
      unreached: Array<[string, string]>;
      saidAt?: number;
      hostMade: EntryRows;
    };
    return { entries: fromRows(entries), unreached: new Map(unreached), saidAt, hostMade: fromRows(hostMade) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      log.warn('Seat watch: record not read', { record: file, err });
    return undefined;
  }
}

/** Replace the record once `lines` are in the log: a line not written is found again. Nothing new, nothing written. */
function saveRecord(
  seat: Seat,
  file: string,
  { entries, unreached, saidAt, hostMade = new Map() }: Snapshot,
  lines: readonly string[],
): void {
  const text = JSON.stringify({
    entries: toRows(entries),
    unreached: [...unreached],
    saidAt,
    hostMade: toRows(hostMade),
  });
  if (lines.length === 0 && fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // First, so that no line is written for a change that could not be recorded.
  fs.writeFileSync(`${file}.tmp`, text);
  appendLines(seat, lines);
  fs.renameSync(`${file}.tmp`, file);
}

function recordFile(seat: Seat): string {
  return path.join(DATA_DIR, 'seat-watch', 'records', `${seat.id}.json`);
}

/** SEAT_WATCH_LOG in `.env` names a file in a folder some seat mounts read-only; unset, no seat sees the log. */
function appendLines(seat: Seat, lines: readonly string[]): void {
  if (lines.length === 0) return;
  const file = envValue('SEAT_WATCH_LOG') ?? path.join(DATA_DIR, 'seat-watch', 'changes.log');
  const stamp = formatLocalStamp(new Date(), TIMEZONE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, lines.map((line) => `${stamp} ${seat.folder} ${line}\n`).join(''));
}

/** Records whose last scan failed, and when that was said last. */
const failing = new Map<string, number>();

/** Whether `at` is, or lies below, a path a scan did not reach. */
function isUnreached(scan: Snapshot, at: string): boolean {
  return isAtOrBelow(scan.unreached, at);
}

/** Walks up from `at`, so it costs no more however many `places` there are. */
function isAtOrBelow(places: { has(at: string): boolean }, at: string): boolean {
  for (let end = at.length; end > 0; end = at.lastIndexOf('/', end - 1)) {
    if (places.has(at.slice(0, end))) return true;
  }
  return false;
}

/** Run a step of the watch. A failure is said hourly while it lasts (its end by scanAndRecord), and never reaches the host write or the sweep. */
function guarded(seat: Seat, step: (record: string) => void): void {
  const file = recordFile(seat);
  try {
    step(file);
  } catch (err) {
    if (Date.now() - (failing.get(file) ?? 0) < HOUR) return;
    failing.set(file, Date.now());
    log.error('Seat watch: scan failed', { seat: seat.folder, record: file, err });
    try {
      appendLines(seat, ["scan failed; the host's own log says why"]);
    } catch (logErr) {
      log.error('Seat watch: log not written', { err: logErr });
    }
  }
}

function standingEntry(at: string, standing: Standing, named: boolean): Entry | undefined {
  if (!standing) return undefined;
  if ('link' in standing) return entryOf('link', standing.link);
  return 'large' in standing ? largeEntry(standing.large) : fileEntry(at, standing.file, named);
}

/** Take out of the record the paths in `gone` and all below them. */
function forget(entries: Map<string, Entry>, gone: Set<string>): void {
  if (gone.size === 0) return;
  for (const at of [...entries.keys()]) if (isAtOrBelow(gone, at)) entries.delete(at);
  gone.clear();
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
    const hostMade = (record.hostMade ??= new Map<string, Entry>());
    const host = hostContent(seat, contract, record);
    const reported = new Map<string, Entry | undefined>();
    const lines: string[] = [];
    // Taken out together: a seat chooses how many there are.
    const gone = new Set<string>();
    const roots = watchedRoots(seat, contract);
    for (const { path: hostPath, was, is } of writes) {
      const root = roots.find((candidate) => hostPath.startsWith(`${candidate.hostPath}/`));
      if (!root) continue;
      const relative = hostPath.slice(root.hostPath.length + 1);
      if (!root.names.some((name) => `${relative}/`.startsWith(`${name}/`) || name.startsWith(`${relative}/`)))
        continue;
      const at = `${root.shown}/${relative}`;
      const named = root.names.includes(relative);
      if (was === 'unread' && !is) {
        gone.add(at);
        if (named) hostMade.delete(at);
        continue;
      }
      forget(entries, gone);
      const last = entries.get(at);
      if (was !== 'unread') {
        const line = describeDifference(record, at, standingEntry(at, was, named), host);
        if (line) lines.push(line);
        if (line && !reported.has(at)) reported.set(at, last);
      }
      const left = standingEntry(at, is, named);
      if (left) entries.set(at, keepSettings(left, last));
      else entries.delete(at);
      if (!named) continue;
      if (left && (was === undefined || was === 'unread')) hostMade.set(at, left);
      else if (!left) hostMade.delete(at);
    }
    forget(entries, gone);
    try {
      saveRecord(seat, file, record, lines);
    } catch (err) {
      // Not said, so the next scan has to find it again.
      for (const [at, last] of reported) {
        if (last) entries.set(at, last);
        else entries.delete(at);
      }
      saveRecord(seat, file, record, []);
      throw err;
    }
  });
}

/** Report what changed since the record and update it. */
function scanAndRecord(seat: Seat, contract: ProviderHostContract): void {
  guarded(seat, (file) => {
    const now = scanSeat(seat, contract);
    const record = readRecord(file);
    now.hostMade = record?.hostMade;
    for (const [at, entry] of now.entries) now.entries.set(at, keepSettings(entry, record?.entries.get(at)));
    const changes = describeChanges(record, now, hostContent(seat, contract, record));
    const over = failing.has(file) ? ['scan works again'] : [];
    saveRecord(seat, file, now, [...over, ...changes, ...describeUnreached(record, now, Date.now())]);
    failing.delete(file);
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
