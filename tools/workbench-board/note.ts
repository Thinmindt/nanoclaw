/**
 * The `/note` write, as decisions: the page with the box, what a note keeps
 * of what was typed, and the line it records. A note is a question or
 * context for the PM; it approves nothing and changes no item. No I/O here.
 */
import { escapeHtml, readItem } from './board.js';
import { HIDDEN, ITEM_ID, type Refusal, type TokenWords, cleanTitle, page } from './move.js';
import type { Found } from './workbench.js';

/** The longest note, in characters, counted once it is cleaned. */
export const NOTE_CAP = 2000;
/** Recorded notes a day, by the host's local clock. */
export const DAILY_NOTE_CAP = 30;
/** A note page's token lasts this long: writing takes longer than tapping Confirm. */
export const NOTE_LIFE_MS = 30 * 60 * 1000;
/** A POST's body: a note at its cap, four bytes a character and each sent as `%XX`, is about 24 KB. */
export const NOTE_BODY_CAP = 32 * 1024;

/** What a note page's token holds: its ticket and, once a tap spent it in time, what became of that tap. */
export interface NotePlan {
  item: string;
  outcome?: string;
}

/** The outcome of a refused tap. */
export const notRecorded = (why: string): string => `the note was not recorded. ${why}`;

const EXPIRED = `The page was open for more than ${NOTE_LIFE_MS / 60_000} minutes.`;

export const NOTE_TOKEN_WORDS: TokenWords<NotePlan> = {
  unknown: 'The board does not know this page any more. It may have restarted since the page opened.',
  expired: EXPIRED,
  used: ({ outcome = notRecorded(EXPIRED) }) => ({
    heading: 'This page was already used',
    page: `The first tap: ${outcome}`,
  }),
};

/** The one ticket file with this id, or what is wrong. */
export function oneTicket(item: string, find: (id: string) => Found[]): { bytes: Buffer } | { problem: string } {
  const found = find(item);
  if (found.length === 0) return { problem: `No ticket ${item} is on the workbench.` };
  if (found.length > 1) return { problem: `${item} is in more than one project.` };
  const [file] = found;
  return 'fault' in file ? { problem: `${item} can't be read: ${file.fault}.` } : file;
}

/** The ticket a GET asks for, with its title as the page shows it, or what is wrong. */
export function planNote(
  query: URLSearchParams,
  find: (id: string) => Found[],
): { item: string; title: string } | { problem: string } {
  const item = query.get('on') ?? '';
  if (!ITEM_ID.test(item)) return { problem: 'That is not a ticket id.' };
  const file = oneTicket(item, find);
  if ('problem' in file) return file;
  const read = readItem(file.bytes.toString('utf8'), item);
  if ('fault' in read) return { problem: `${item} can't be read: ${read.fault}.` };
  return { item, title: cleanTitle(read.title) };
}

/** Kept in a note though a title loses them: a line break, a tab, and the joiner and U+FE0F that emoji need. */
const KEPT = '\n\t\u200D\uFE0F';

/** What was typed, less every character that shows nothing but those in KEPT, so no hidden words reach the PM. */
export function cleanNote(typed: string): string {
  return typed
    .replaceAll('\r\n', '\n')
    .replace(/(?![\n\t])\p{White_Space}/gu, ' ')
    .replace(HIDDEN, (c) => (KEPT.includes(c) ? c : ''));
}

/** Why a cleaned note is not taken, or null. */
export function noteRefusal(text: string): Refusal | null {
  if (text.replace(HIDDEN, '').trim() === '') {
    return { status: 400, reason: 'empty note', page: 'The note was empty.' };
  }
  const { length } = Array.from(text);
  if (length <= NOTE_CAP) return null;
  return {
    status: 400,
    reason: 'note too long',
    page: `The note has ${length} characters, and ${NOTE_CAP} is the most.`,
  };
}

export interface NoteLine {
  n: number;
  time: string;
  item: string;
  login: string;
  text: string;
}

/**
 * The line a note appends to `notes.jsonl`, or the day's cap. A line that does
 * not parse stops nothing: it counts toward the number only, so its own is not
 * used again. After a last line cut short, the note starts on a line of its own.
 */
export function nextNote(
  notes: string,
  note: Omit<NoteLine, 'n'>,
): { line: NoteLine; before: string } | { refusal: Refusal } {
  const lines = notes.split('\n').filter((line) => line !== '');
  let n = lines.length;
  let today = 0;
  for (const text of lines) {
    let line: Partial<NoteLine> | null;
    try {
      line = JSON.parse(text);
    } catch {
      continue;
    }
    if (Number.isInteger(line?.n)) n = Math.max(n, line!.n!);
    if (String(line?.time).startsWith(note.time.slice(0, 10))) today++;
  }
  if (today >= DAILY_NOTE_CAP) {
    const full = `Today's cap of ${DAILY_NOTE_CAP} notes is reached. Try again tomorrow.`;
    return { refusal: { status: 429, reason: 'daily cap', page: full } };
  }
  return { line: { n: n + 1, ...note }, before: notes === '' || notes.endsWith('\n') ? '' : '\n' };
}

const shown = (text: string): string => `<p class="text">${escapeHtml(text)}</p>`;

export function renderNoteForm(plan: { item: string; title: string }, token: string): string {
  return page(
    `Note on ${plan.item}`,
    `<p class="id">${escapeHtml(plan.item)}</p>` +
      `<h1>${escapeHtml(plan.title)}</h1>` +
      '<form method="post" action="/note">' +
      `<input type="hidden" name="token" value="${escapeHtml(token)}">` +
      `<input type="hidden" name="on" value="${escapeHtml(plan.item)}">` +
      `<label for="text">A question or context, ${NOTE_CAP} characters at most. A note approves nothing.</label>` +
      '<textarea id="text" name="text" rows="10"></textarea>' +
      '<button type="submit">Send</button></form>',
  );
}

export function renderNoteProblem(problem: string): string {
  return page("Can't write a note", `<h1>Can't write a note</h1><p>${escapeHtml(problem)}</p>`);
}

/** `typed` is shown so it can be copied; `fresh` is the ticket whose note page is linked. */
export function renderNoteRefused(refused: Refusal, typed = '', fresh = ''): string {
  const heading = refused.heading ?? 'The note was not recorded';
  const link = ITEM_ID.test(fresh) ? `<p><a href="/note?on=${fresh}">Open a new note page</a></p>` : '';
  return page(
    heading,
    `<h1>${heading}</h1><p>${escapeHtml(refused.page)}</p>${typed && `<p>You typed:</p>${shown(typed)}`}${link}`,
  );
}

export function renderNoteRecorded(line: NoteLine): string {
  return page(
    `Note #${line.n}`,
    `<h1>Note #${line.n}</h1><p>On ${line.item}, recorded.</p>${shown(line.text)}` +
      `<p><a href="/site/items/${line.item}.html">Back to ${line.item}</a></p>`,
  );
}
