/**
 * The plant decisions: `/plants/log`'s cards from `status.json`, whether a tap or an
 * undo becomes a line in `inbox.jsonl`, and the list of recent taps read back from it.
 * Pure: text in, page, line or list out.
 *
 * `status.json` and `inbox.jsonl` sit in `agent-share/plants/`, written by the
 * plant model's side (its page.py). Its fold accepts only the
 * tap shapes below, so they are fixed here, and `status.json` never widens
 * them: it only says which plant ids exist today. The house buttons need
 * nothing from it, as in the fold.
 */
import { escapeHtml } from './board.js';

/** What a Check tap may report, as page.py's fold takes it. */
const CHECK_OBS: readonly unknown[] = ['bone_dry', 'dry', 'slightly_dry', 'moist', 'wet'];

/** The house-level buttons: each id takes one type, and only that one. */
const CHORES: Record<string, { type: string; label: string }> = {
  house: { type: 'photos', label: 'Photos sent' },
  jars: { type: 'refresh', label: 'Jars refreshed' },
};

/** The buttons on each plant's card. */
const PLANT_TAPS = [
  { type: 'water', obs: null, label: 'Watered' },
  { type: 'check', obs: 'wet', label: 'Still wet' },
  { type: 'check', obs: 'dry', label: 'Dry' },
];

/** Page taps a day, counted on the inbox's `src: "page"` lines of the server's local day, undo lines left out. */
export const DAILY_TAP_CAP = 50;

/** The id of a planned one-off job, which a `done` names. Whether the job exists is the fold's check. */
const ITEM_ID = /^[a-z0-9-]{1,64}$/;

/** How long a tap can be undone and stays in the list. */
const RECENT_MS = 24 * 60 * 60_000;

/** The same tap again this soon is a double press, not more care. */
const REPEAT_MS = 10_000;

/** How far the last tap's stamp may be ahead of the clock before a tap is refused. */
const AHEAD_MS = 60_000;

export interface PlantStatus {
  plants: Record<string, Record<string, unknown>>;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

export function parseStatus(text: string): PlantStatus {
  const data = record(JSON.parse(text));
  const plants = Object.fromEntries(Object.entries(record(data.plants)).map(([id, plant]) => [id, record(plant)]));
  return { plants };
}

/**
 * The server's own time at `offset` minutes east of UTC, with that offset:
 * page.py files a tap under `ts[:10]` and shows `ts[11:16]`.
 */
export function localIsoTime(date: Date, offset: number): string {
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const abs = Math.abs(offset);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${local}${offset < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function isOffered(plant: unknown, type: unknown, obs: unknown, status: PlantStatus): boolean {
  if (typeof plant !== 'string') return false;
  if (type === 'water') return obs === null && Object.hasOwn(status.plants, plant);
  // A plant only, even if status.json names a plant like a chore.
  if (type === 'feed') return obs === null && Object.hasOwn(status.plants, plant) && !Object.hasOwn(CHORES, plant);
  if (type === 'check') return CHECK_OBS.includes(obs) && Object.hasOwn(status.plants, plant);
  if (type === 'done') return Object.hasOwn(status.plants, plant);
  return Object.hasOwn(CHORES, plant) && CHORES[plant].type === type && obs === null;
}

/** The fields a body gives its line, or null when it is no tap or undo the pages offer. */
function lineFields({ plant, type, ...rest }: Record<string, unknown>, status: PlantStatus) {
  const only = (name: string) => Object.keys(rest).every((key) => key === name);
  const { obs = null, item, of } = rest;
  if (type === 'undo') return only('of') ? { plant, type, of } : null;
  if (type === 'done') {
    const named = only('item') && typeof item === 'string' && ITEM_ID.test(item);
    return named && isOffered(plant, type, null, status) ? { plant, type, item } : null;
  }
  return only('obs') && isOffered(plant, type, obs, status) ? { plant, type, obs } : null;
}

/** A `src: "page"` line of the inbox, as this server wrote it. */
interface PageLine {
  ts: string;
  /** `ts` in milliseconds. */
  time: number;
  plant: string;
  type: string;
  obs?: string | null;
  item?: string;
  /** On an undo, the `ts` of the tap it takes back. */
  of?: string;
}

/** The page lines of the inbox's end. A line cut by its start does not parse and is left out. */
function pageLines(inbox: string): PageLine[] {
  return inbox.split('\n').flatMap((line) => {
    try {
      const entry = record(JSON.parse(line));
      const ts = String(entry.ts);
      const time = Date.parse(ts);
      return entry.src === 'page' && !Number.isNaN(time) ? [{ ...entry, ts, time } as PageLine] : [];
    } catch {
      return [];
    }
  });
}

/** The taps of the last 24 hours, oldest first, each with the `ts` of its undo if it has one. */
function recentTaps(lines: PageLine[], now: Date): (PageLine & { undone?: string })[] {
  const undos = new Map(lines.filter((line) => line.type === 'undo').map((undo) => [undo.of, undo.ts]));
  return lines
    .filter((line) => line.type !== 'undo' && now.getTime() - line.time <= RECENT_MS)
    .map((tap) => ({ ...tap, undone: undos.get(tap.ts) }));
}

function plantName(plant: string, status: PlantStatus): string {
  return String(status.plants[plant]?.name ?? plant);
}

/** What `/plants/taps` answers: a field with nothing to say is left out of the JSON. */
export function listTaps(inbox: string, status: PlantStatus, now: Date): object[] {
  return recentTaps(pageLines(inbox), now).map(({ ts, plant, type, obs, item, undone }) => ({
    ts,
    plant,
    name: plantName(plant, status),
    type,
    obs: obs ?? undefined,
    item,
    undone,
  }));
}

export type TapDecision = { line: string; reply: { ts: string; name: string } } | { status: number; error: string };

/**
 * One tap or undo: the body the page sent, read against today's `status.json` and
 * the end of the inbox as it stands, at the server's time and its `offset` in
 * minutes east of UTC. Returns the line to append and the answer, or why not.
 */
export function decideTap(body: string, status: PlantStatus, inbox: string, now: Date, offset: number): TapDecision {
  let tap: Record<string, unknown>;
  try {
    tap = record(JSON.parse(body));
  } catch {
    return { status: 400, error: 'the body is not JSON' };
  }
  const fields = lineFields(tap, status);
  if (!fields) return { status: 400, error: 'not a tap this page offers' };

  const lines = pageLines(inbox);
  const last = lines.at(-1);
  if (last && last.time - now.getTime() > AHEAD_MS) {
    return { status: 409, error: `the last tap is stamped ${last.ts}, ahead of the server's clock` };
  }
  // Each stamp is later than the last, so `ts` names one tap and the fold can say how far it read.
  const ts = localIsoTime(new Date(Math.max(now.getTime(), last ? last.time + 1000 : 0)), offset);

  const taps = recentTaps(lines, now);
  if (fields.type === 'undo') {
    const undoing = taps.find((other) => other.ts === fields.of && other.plant === fields.plant);
    if (!undoing) return { status: 409, error: 'no such tap in the last 24 hours' };
    if (undoing.undone) return { status: 409, error: 'it was already undone' };
  } else {
    // In whole seconds, as the stamps are.
    const second = Math.floor(now.getTime() / 1000) * 1000;
    const repeated = taps.find(
      (other) =>
        !other.undone &&
        (fields.type === 'done'
          ? other.item === fields.item
          : other.plant === fields.plant &&
            other.type === fields.type &&
            other.obs === fields.obs &&
            second - other.time <= REPEAT_MS),
    );
    if (repeated) {
      return { status: 409, error: `it was already recorded, ${repeated.ts.slice(0, 16).replace('T', ' ')}` };
    }
    const today = ts.slice(0, 10);
    const tapsToday = lines.filter((line) => line.type !== 'undo' && line.ts.startsWith(today)).length;
    if (tapsToday >= DAILY_TAP_CAP) return { status: 429, error: `today already holds ${DAILY_TAP_CAP} page taps` };
  }
  // Another writer's last line may lack its newline; the tap must not join it.
  const lead = inbox === '' || inbox.endsWith('\n') ? '' : '\n';
  return {
    line: `${lead}${JSON.stringify({ ts, ...fields, src: 'page' })}\n`,
    reply: { ts, name: plantName(String(fields.plant), status) },
  };
}

/** A field from status.json as text; the model writes null for a date it does not have. */
function field(value: unknown): string {
  return escapeHtml(String(value ?? '—'));
}

function button(plant: string, tap: { type: string; obs?: string | null; label: string }): string {
  const obs = tap.obs ? ` data-obs="${tap.obs}"` : '';
  return `<button type="button" data-plant="${escapeHtml(plant)}" data-type="${tap.type}"${obs}>${tap.label}</button>`;
}

export function renderPlants(status: PlantStatus): string {
  const cards = Object.entries(status.plants)
    .map(
      ([id, plant]) =>
        `<article class="card"><h3>${field(plant.name)}</h3>` +
        `<p class="tags">Last watered ${field(plant.last_water)} · Due ${field(plant.due)} · ` +
        `Confidence ${field(plant.confidence)}</p>` +
        `<p class="taps">${PLANT_TAPS.map((tap) => button(id, tap)).join(' ')}</p></article>`,
    )
    .join('');
  const chores = Object.entries(CHORES)
    .map(([id, chore]) => button(id, chore))
    .join(' ');
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Plants</title><link rel="stylesheet" href="/board.css"><script src="/plant-taps.js" defer></script></head><body>' +
    '<p class="tap-status" id="tap-status" role="status"></p>' +
    `<section class="taps">${chores}</section>` +
    `<main class="plants">${cards}</main></body></html>`
  );
}
