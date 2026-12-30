/**
 * What the host has running, and a request to stop one entry of it, as
 * decisions: what the list page shows, which entry may be stopped, and what
 * each page says. The host does the stopping; the board only asks. No I/O
 * here: host-files.ts reads the list and appends the request.
 */
import { escapeHtml } from './board.js';
import { type Refusal, TOKEN_LIFE_MS, type TokenWords, cleanTitle, page } from './move.js';

/**
 * One entry of the host's list, as `src/cli/resources/running.ts` writes it. The kind, the state and the device are
 * the host's own words; the id, the seat and the conversation can hold what someone else chose.
 */
export interface Entry {
  id: string;
  kind: 'playground run' | 'conversation';
  seat: string;
  state: 'working' | 'idle';
  /** A conversation's room and thread, or its task; may be empty. */
  conversation?: string;
  /** The next three are a playground run's only. */
  started_at?: string;
  time_limit_s?: number;
  device?: 'CPU' | 'GPU';
  /** When the host will stop it, once a stop has been asked for. */
  stop_at?: string;
}

export interface HostList {
  written_at?: string;
  /** When the host last looked for stop requests; absent while it takes none. */
  requests_read_at?: string;
  running: Entry[];
}

/** One line of the request file, in the shape of the add-playground skill's `stop-request.example.jsonl`. */
export interface StopRequest {
  time: string;
  id: string;
  kind: string;
  seat: string;
  login: string;
}

/** The host writes its list, and looks for requests, every 5 seconds; a time older than this means it stopped. */
const FRESH_MS = 30_000;

/** A missing time, one that does not parse and one still to come are not fresh. */
function isFresh(time: string | undefined, now: number): boolean {
  const age = now - Date.parse(time ?? '');
  return age >= 0 && age <= FRESH_MS;
}

/** A time as the pages show it, by the host's local clock: `Dec 30, 20:08:05`. */
function clock(time: string | number): string {
  return new Date(time).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

const NOT_ANSWERING = "The host isn't answering.";
const NOT_TAKING = "The host isn't taking stop requests.";

/** Why this entry may not be stopped now, or null. */
function entryRefusal(entry: Entry | undefined): Refusal | null {
  const refusal = (reason: string, page: string) => ({ status: 409, reason, page });
  if (!entry) return refusal('not on the list', "It is not on the host's list. It has probably ended.");
  if (entry.stop_at)
    return refusal('already being stopped', `It is already being stopped, at ${clock(entry.stop_at)}.`);
  if (entry.state !== 'working') return refusal('idle', 'It is idle now, so there is nothing to stop.');
  return null;
}

/** The entry with this id if a stop may be asked for it now, or why not. `list` is null when it could not be read. */
export function findStoppable(list: HostList | null, id: string, now: number): { entry: Entry } | { refusal: Refusal } {
  if (!isFresh(list?.written_at, now)) {
    return { refusal: { status: 503, reason: 'host not answering', page: NOT_ANSWERING } };
  }
  if (!isFresh(list?.requests_read_at, now)) {
    return { refusal: { status: 503, reason: 'host not taking requests', page: NOT_TAKING } };
  }
  const entry = list!.running.find((e) => e.id === id);
  const refusal = entryRefusal(entry);
  return refusal ? { refusal } : { entry: entry! };
}

/** Why a confirmed stop of the entry the page showed may not be asked for, or null. */
export function stopRefusal(list: HostList | null, shown: Entry, now: number): Refusal | null {
  const found = findStoppable(list, shown.id, now);
  if ('refusal' in found) return found.refusal;
  const same = (['kind', 'seat', 'started_at', 'conversation'] as const).every(
    (key) => found.entry[key] === shown[key],
  );
  return same ? null : { status: 409, reason: 'entry changed', page: 'It changed since the page was shown.' };
}

/** What a confirm page's token holds: the entry as shown and, once a tap spent it in time, what became of that tap. */
export interface StopPlan {
  entry: Entry;
  outcome?: string;
}

/** The outcome of a refused tap, and of one that was taken. */
export const notAsked = (why: string): string => `the host was not asked. ${why}`;
export const asked = (at: number): string => `the host was asked at ${clock(at)}.`;

const EXPIRED = `The page was open for more than ${TOKEN_LIFE_MS / 60_000} minutes.`;

export const STOP_TOKEN_WORDS: TokenWords<StopPlan> = {
  unknown: 'The board does not know this confirm. It may have restarted since the page opened.',
  expired: EXPIRED,
  used: ({ outcome = notAsked(EXPIRED) }) => ({
    heading: 'This confirm was already used',
    page: `The first tap: ${outcome}`,
  }),
};

/** The seat, the kind, and the conversation's name (the id for a run, or when no name is left); then a run's own facts. */
function facts(entry: Entry): string {
  const name = cleanTitle(entry.conversation ?? '').trim() || entry.id;
  const run =
    entry.kind === 'playground run'
      ? `<p>Started ${clock(entry.started_at!)}, limit ${entry.time_limit_s} s, ${entry.device}</p>`
      : '';
  return `<h2>${escapeHtml(cleanTitle(entry.seat))}</h2><p class="id">${entry.kind} ${escapeHtml(name)}</p>${run}`;
}

function card(entry: Entry, taking: boolean): string {
  const stop = entry.stop_at ? `, stops at ${clock(entry.stop_at)}` : '';
  const link =
    taking && !entryRefusal(entry)
      ? `<p><a class="stop" href="/running/stop?id=${encodeURIComponent(entry.id)}">Stop</a></p>`
      : '';
  return `<section class="card">${facts(entry)}<p>${entry.state}${stop}</p>${link}</section>`;
}

/** The list page. `list` is null when it could not be read. */
export function renderRunning(list: HostList | null, now: number): string {
  const answering = isFresh(list?.written_at, now);
  const taking = answering && isFresh(list?.requests_read_at, now);
  const running = list?.running ?? [];
  let state = '';
  if (!answering) state = NOT_ANSWERING;
  else if (running.length === 0) state = 'Nothing running.';
  else if (!taking) state = NOT_TAKING;
  return page(
    "What's running",
    "<h1>What's running</h1>" +
      (state && `<p>${state}</p>`) +
      (list?.written_at ? `<p>The list is from ${clock(list.written_at)}.</p>` : '') +
      running.map((entry) => card(entry, taking)).join(''),
  );
}

const TO_LIST = '<p><a href="/running">What\'s running</a></p>';

/** What a stop does to each kind when its time comes. */
const THEN = {
  'playground run': 'A new run can take the slot at once.',
  conversation:
    'It stops whatever that conversation is working on then, and the seat starts again at once with a note.',
};

export function renderStopConfirm(entry: Entry, token: string): string {
  return page(
    `Stop this ${entry.kind}?`,
    `<h1>Stop this ${entry.kind}?</h1>${facts(entry)}` +
      '<p>It gets a 5-minute warning, then it is stopped.</p>' +
      `<p>${THEN[entry.kind]}</p>` +
      "<p>A stop can't be called off. A host restart before the time drops a conversation's stop.</p>" +
      "<p>If it finishes on its own in those 5 minutes, or isn't working when the time comes, nothing is stopped. " +
      'That is a normal ending.</p>' +
      '<form method="post" action="/running/stop">' +
      `<input type="hidden" name="token" value="${escapeHtml(token)}">` +
      '<input class="tick" type="checkbox" id="tick" name="tick" autocomplete="off">' +
      '<label for="tick">This is the one I want to stop</label>' +
      `<button class="confirm" type="submit">Stop it in 5 minutes</button></form>${TO_LIST}`,
  );
}

export function renderStopProblem(problem: string): string {
  return page("Can't stop this", `<h1>Can't stop this</h1><p>${escapeHtml(problem)}</p>${TO_LIST}`);
}

export function renderStopRefused(refused: Refusal): string {
  const heading = refused.heading ?? 'The host was not asked';
  return page(heading, `<h1>${heading}</h1><p>${escapeHtml(refused.page)}</p>${TO_LIST}`);
}

export function renderAsked(entry: Entry, at: number): string {
  return page(
    'The host was asked',
    `<h1>The host was asked at ${clock(at)}</h1>${facts(entry)}` +
      "<p>Still on the list with no stop time, 30 seconds to 5 minutes from now, means the host didn't take it.</p>" +
      "<p>After the 5 minutes it was stopped, ended by itself, or wasn't working then. All three are normal. For " +
      `anything else, the host's stop log has the reason.</p>${TO_LIST}`,
  );
}
