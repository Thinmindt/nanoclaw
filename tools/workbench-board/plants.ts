/**
 * The plant decisions: `/plants/log`'s cards from `status.json`, and whether a tap
 * becomes a line in `inbox.jsonl`. Pure: text in, page or line out.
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

/** Page taps a day, counted on the inbox's `src: "page"` lines of the server's local day. */
export const DAILY_TAP_CAP = 50;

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
  return Object.hasOwn(CHORES, plant) && CHORES[plant].type === type && obs === null;
}

export type TapDecision = { line: string; ts: string } | { status: number; error: string };

/**
 * One tap: the body the page sent, read against today's `status.json` and the
 * end of the inbox as it stands, stamped `ts`. Returns the line to append, or
 * why not. A line cut by the start of that end does not parse and is not counted.
 */
export function decideTap(body: string, status: PlantStatus, inbox: string, ts: string): TapDecision {
  let tap: Record<string, unknown>;
  try {
    tap = record(JSON.parse(body));
  } catch {
    return { status: 400, error: 'the body is not JSON' };
  }
  const { plant, type, obs = null, ...rest } = tap;
  if (Object.keys(rest).length > 0 || !isOffered(plant, type, obs, status)) {
    return { status: 400, error: 'not a tap this page offers' };
  }
  const today = ts.slice(0, 10);
  const tapsToday = inbox.split('\n').filter((line) => {
    try {
      const entry = record(JSON.parse(line));
      return entry.src === 'page' && String(entry.ts).startsWith(today);
    } catch {
      return false;
    }
  }).length;
  if (tapsToday >= DAILY_TAP_CAP) return { status: 429, error: `today already holds ${DAILY_TAP_CAP} page taps` };
  // Another writer's last line may lack its newline; the tap must not join it.
  const lead = inbox === '' || inbox.endsWith('\n') ? '' : '\n';
  return { line: `${lead}${JSON.stringify({ ts, plant, type, obs, src: 'page' })}\n`, ts };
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
