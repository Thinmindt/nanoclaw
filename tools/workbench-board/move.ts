/**
 * The `/move` write, as decisions: the confirm page the host
 * renders from the item file, the token that binds a tap to the file as
 * shown, the checks a POST must pass, and the line it records. The checks
 * fail closed. No I/O here but the hash and the token's random bytes; the
 * files are read and written by workbench.ts and move-record.ts.
 */
import crypto from 'node:crypto';
import type http from 'node:http';

import { escapeHtml, isState, readItem, type State } from './board.js';
import type { Found } from './workbench.js';

export const ITEM_ID = /^[a-z0-9-]+-[0-9]+$/;
/** The longest title the confirm page shows, in characters. */
export const TITLE_CAP = 120;
/** A POST sooner than this after its page was rendered is refused: a tap that landed before the owner read it. */
export const FLOOR_MS = 1000;
/** A confirm page's token lasts this long. */
export const TOKEN_LIFE_MS = 10 * 60 * 1000;
/** The tokens the server holds; rendering one more drops the oldest. */
export const TOKEN_STORE = 16;
/** Recorded moves a day, by the host's local clock. */
export const DAILY_MOVE_CAP = 20;
/** A POST's body holds one token and the tick; anything over this is refused, read no further. */
export const MOVE_BODY_CAP = 4 * 1024;

/**
 * What a title loses, since it could make it read as something else: all but letters, accents, numbers,
 * punctuation, symbols and plain spaces; then what Unicode calls default ignorable, and U+2800, a symbol
 * that shows as a blank.
 */
export const HIDDEN = /[^\p{L}\p{M}\p{N}\p{P}\p{S} ]|[\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** The title as the page shows it; any other space becomes a plain one, so no two words join. */
export function cleanTitle(title: string): string {
  return Array.from(title.replace(/\p{White_Space}/gu, ' ').replace(HIDDEN, ''))
    .slice(0, TITLE_CAP)
    .join('');
}

/** A move the confirm page showed, as its token holds it. */
export interface Plan {
  item: string;
  from: State;
  to: State;
  title: string;
  /** The item file's sha256 as rendered. */
  sha256: string;
}

export function sha256(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** The move a GET asks for, read from the one item file `find` returns, or what is wrong. */
export function planMove(query: URLSearchParams, find: (id: string) => Found[]): Plan | { problem: string } {
  const item = query.get('item') ?? '';
  const to = query.get('to');
  if (!ITEM_ID.test(item)) return { problem: 'That is not an item id.' };
  const found = find(item);
  if (found.length === 0) return { problem: `No item ${item} is on the workbench.` };
  if (found.length > 1) return { problem: `${item} is in more than one project.` };
  const [file] = found;
  if ('fault' in file) return { problem: `${item} can't be read: ${file.fault}.` };
  const read = readItem(file.bytes.toString('utf8'), item);
  if ('fault' in read) return { problem: `${item} can't be read: ${read.fault}.` };
  if (!isState(to)) return { problem: 'That is not a state.' };
  if (to === read.state) return { problem: `${item} is already ${to}.` };
  const title = cleanTitle(read.title);
  if (title.trim() === '') return { problem: `${item} has no readable title.` };
  return { item, from: read.state, to, title, sha256: sha256(file.bytes) };
}

interface Held<P> {
  plan: P;
  renderedAt: number;
  used: boolean;
}

/** What a page says about a token that is refused. */
export interface TokenWords<P> {
  unknown: string;
  expired: string;
  used: (plan: P) => { heading: string; page: string };
}

/** One route's tokens, in memory: a restart forgets them all. */
export class Tokens<P> {
  private readonly held = new Map<string, Held<P>>();

  constructor(
    private readonly lifeMs: number,
    private readonly words: TokenWords<P>,
  ) {}

  issue(plan: P, now: number): string {
    const token = crypto.randomBytes(18).toString('base64url');
    this.held.set(token, { plan, renderedAt: now, used: false });
    if (this.held.size > TOKEN_STORE) this.held.delete(this.held.keys().next().value!);
    return token;
  }

  /** Spends the token, whatever the POST's fate after this. */
  take(token: string, now: number): { plan: P; renderedAt: number } | { refusal: Refusal } {
    const held = this.held.get(token);
    if (!held) return { refusal: refusal(400, 'unknown token', this.words.unknown) };
    if (held.used) return { refusal: { status: 409, reason: 'token already used', ...this.words.used(held.plan) } };
    held.used = true;
    if (now - held.renderedAt > this.lifeMs) return { refusal: refusal(400, 'token expired', this.words.expired) };
    return held;
  }
}

export const MOVE_TOKEN_WORDS: TokenWords<Plan> = {
  unknown: 'This confirm is not known to the board.',
  expired: 'This confirm has expired.',
  used: () => ({
    heading: 'This confirm was already used',
    page: 'A confirm records one move at most, so nothing more was recorded.',
  }),
};

/** Why a POST was refused: its status, the log's reason, and the page's sentence (and heading, if not the usual). */
export interface Refusal {
  status: number;
  reason: string;
  page: string;
  heading?: string;
}

const refusal = (status: number, reason: string, page: string): Refusal => ({ status, reason, page });

/**
 * Whether a GET of the confirm page is a page load. A page in the frame can
 * load `/move` as an image or a stylesheet with no tap, and each load would
 * push one of the owner's tokens out of the store; a browser says what it is
 * loading in `Sec-Fetch-Dest`. A client that sends none is taken.
 */
export function isPageLoad(headers: http.IncomingHttpHeaders): boolean {
  const dest = headers['sec-fetch-dest'];
  return dest === undefined || dest === 'document';
}

/** Whether a tap landed before the owner could have read the page. */
export function tooSoon(renderedAt: number, now: number): Refusal | null {
  return now - renderedAt < FLOOR_MS ? refusal(425, 'too soon after the page', 'The tap came too soon.') : null;
}

/**
 * The checks on the request itself. Serve replaces `Tailscale-User-Login`
 * with the sender's tailnet login, so the login refuses everyone but the
 * owner; the fetch metadata and the Origin refuse a tap that did not come from
 * the board's own page in the owner's own browser.
 */
export function requestRefusal(
  headers: http.IncomingHttpHeaders,
  config: { host: string; login: string },
): Refusal | null {
  const site = headers['sec-fetch-site'];
  if (site === undefined) return refusal(403, 'no Sec-Fetch-Site', 'It did not say where it came from.');
  if (site !== 'same-origin') return refusal(403, 'cross-site', 'It came from another site.');
  if (headers['sec-fetch-user'] !== '?1') return refusal(403, 'not a user tap', 'It was not a tap.');
  if (headers.origin !== `https://${config.host}`) return refusal(403, 'wrong origin', 'It came from another page.');
  if (headers['tailscale-user-login'] !== config.login) {
    return refusal(403, "not the owner's login", "It was not the owner's login.");
  }
  return null;
}

export interface MoveLine {
  n: number;
  time: string;
  item: string;
  from: State;
  to: State;
  login: string;
  sha256: string;
}

/** The line a move appends to `moves.jsonl`, numbered after the file's last; or the day's cap. */
export function nextMove(
  moves: string,
  plan: Plan,
  login: string,
  time: string,
): { line: MoveLine } | { refusal: Refusal } {
  const lines = moves
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as MoveLine);
  const today = lines.filter((line) => line.time.slice(0, 10) === time.slice(0, 10)).length;
  if (today >= DAILY_MOVE_CAP) {
    return { refusal: refusal(429, 'daily cap', `Today's cap of ${DAILY_MOVE_CAP} moves is reached.`) };
  }
  const n = (lines.at(-1)?.n ?? 0) + 1;
  return { line: { n, time, item: plan.item, from: plan.from, to: plan.to, login, sha256: plan.sha256 } };
}

export function page(title: string, body: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${escapeHtml(title)}</title><link rel="stylesheet" href="/board.css"></head><body>` +
    `<main class="move">${body}<p><a href="/">Back to the board</a></p></main></body></html>`
  );
}

/**
 * Top to bottom: the target, the current state, the id, the title; then the box, and the button it shows.
 * Autocomplete is off so that a browser loading the page again on Back does not tick the box itself.
 */
export function renderConfirm(plan: Plan, token: string): string {
  const approval =
    plan.to === 'Agreed' || plan.to === 'ToDo' ? ' <span class="approval">This move is an approval.</span>' : '';
  return page(
    `Move ${plan.item}?`,
    `<p class="target">Move to <strong>${escapeHtml(plan.to)}</strong>${approval}</p>` +
      `<p>Now ${escapeHtml(plan.from)}</p>` +
      `<p class="id">${escapeHtml(plan.item)}</p>` +
      `<h1>${escapeHtml(plan.title)}</h1>` +
      '<form method="post" action="/move">' +
      `<input type="hidden" name="token" value="${escapeHtml(token)}">` +
      '<input class="tick" type="checkbox" id="tick" name="tick" autocomplete="off">' +
      '<label for="tick">This is the move I want</label>' +
      '<button class="confirm" type="submit">Confirm the move</button></form>',
  );
}

export function renderProblem(problem: string): string {
  return page("Can't move this", `<h1>Can't move this</h1><p>${escapeHtml(problem)}</p>`);
}

export function renderRefused(refused: Refusal): string {
  const heading = refused.heading ?? 'The move was not recorded';
  return page(heading, `<h1>${heading}</h1><p>${escapeHtml(refused.page)}</p>`);
}

export function renderRecorded(line: MoveLine): string {
  return page(
    `Move #${line.n}`,
    `<h1>Move #${line.n}</h1><p>${escapeHtml(line.item)} from ${escapeHtml(line.from)} to ` +
      `${escapeHtml(line.to)}, recorded.</p>`,
  );
}
