/**
 * The page's script on a stand-in page, with the server's own decisions behind
 * `fetch`: what it sends, what a card shows, and what the message says. The
 * rows named in the tests are those of the work item's decision table.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Element, documentOf, h } from './fake-page.js';
import { decideTap, listTaps, parseStatus } from './plants.js';

const status = parseStatus(JSON.stringify({ plants: { pothos: { name: 'Pothos' }, fern: { name: 'Boston fern' } } }));

/** The server: its inbox, its clock, and the requests it got. */
let inbox: string;
let now: Date;
let requests: string[];

const at = (time: string, day = '2026-12-31') => (now = new Date(`${day}T${time}-08:00`));
const stamp = (time: string, day = '2026-12-31') => `${day}T${time}-08:00`;

async function server(url: string, sent?: { body: string }) {
  requests.push(sent?.body ?? url);
  if (!sent) return { ok: true, json: async () => JSON.parse(JSON.stringify(listTaps(inbox, status, now))) };
  const decision = decideTap(sent.body, status, inbox, now, -480);
  if ('error' in decision) return { ok: false, json: async () => ({ error: decision.error }) };
  inbox += decision.line;
  return { ok: true, json: async () => decision.reply };
}

/** The server gets the request, and only its answer is lost. */
const noAnswer = async (url: string, sent?: { body: string }) => {
  await server(url, sent);
  throw new TypeError('network');
};

/** A tap already in the inbox when the page opens. */
async function tapped(time: string, plant: string, type: string, more: object = {}, day?: string): Promise<void> {
  at(time, day);
  expect(await server('/plants/tap', { body: JSON.stringify({ plant, type, ...more }) })).toMatchObject({ ok: true });
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

/** The page last opened. */
let body: Element;

/** Opens a page, or loads it again, and waits for its list. */
async function open(page: Element): Promise<void> {
  body = page;
  vi.stubGlobal('document', documentOf(body));
  vi.resetModules();
  await import('./plant-taps.js');
  await settled();
}

const button = (text: string, plant: string, type: string, more: Record<string, string> = {}) =>
  h('button', { 'data-plant': plant, 'data-type': type, ...more }, text);

/** A card for a soil check, as the plant page's author writes it. */
const soilCard = (plant: string) =>
  h(
    'li',
    {},
    h(
      'div',
      { class: 'taps' },
      button('Watered', plant, 'water'),
      button('Dry', plant, 'check', { 'data-obs': 'dry' }),
      button('Still wet', plant, 'check', { 'data-obs': 'wet' }),
    ),
  );
const doneCard = (plant: string, item: string) => h('li', {}, button('Done', plant, 'done', { 'data-item': item }));

/** A page of cards. `foldedThrough` is its `data-folded-through`; undefined leaves the attribute out. */
const page = (foldedThrough: string | undefined, ...cards: Element[]) =>
  h(
    'body',
    foldedThrough === undefined ? {} : { 'data-folded-through': foldedThrough },
    h('section', { id: 'recent-taps' }),
    ...cards,
    h('p', { id: 'tap-status' }),
  );

const press = async (inside: Element, text: string) => {
  await inside
    .querySelectorAll('button')
    .find((one) => one.textContent === text)!
    .click();
};
const byId = (id: string) => documentOf(body).getElementById(id)!;
/** The lines of the list of recent taps, newest first. */
const listed = () => byId('recent-taps').querySelectorAll('li');
const message = () => byId('tap-status').textContent;

const OPEN = { tapped: undefined, pressed: [], undo: [] };
const look = (card: Element) => ({
  tapped: card.dataset.tapped,
  pressed: card
    .querySelectorAll('button')
    .flatMap((one) => (one.getAttribute('aria-pressed') ? [one.textContent] : [])),
  undo: card.querySelectorAll('[data-undo]').map((one) => one.dataset.undo),
});
const marked = (type: string, pressed: string[], time: string) => ({ tapped: type, pressed, undo: [stamp(time)] });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  inbox = '';
  at('09:00:00');
  requests = [];
  vi.stubGlobal('fetch', server);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('which listed taps mark a card', () => {
  it('none when the list cannot be read, which the message says; a tap made here still does (row 1)', async () => {
    await tapped('09:00:00', 'pothos', 'water');
    vi.stubGlobal('fetch', async () => ({ ok: false, json: async () => JSON.parse('board unavailable') }));
    const card = soilCard('pothos');
    await open(page('', card));
    expect(look(card)).toEqual(OPEN);
    expect(message()).toBe("Recent taps couldn't be loaded");

    vi.stubGlobal('fetch', server);
    at('10:00:00');
    await press(card, 'Dry');
    expect(look(card)).toEqual(marked('check', ['Dry'], '10:00:00'));
  });

  it('none when the list fails after a tap made here, whose message and mark stay (row 1)', async () => {
    let fail = (_reason: Error): void => undefined;
    vi.stubGlobal('fetch', () => new Promise((_resolve, reject) => (fail = reject)));
    const card = soilCard('pothos');
    await open(page('', card));
    vi.stubGlobal('fetch', server);
    at('10:00:00');
    await press(card, 'Dry');
    fail(new TypeError('network'));
    await settled();
    expect(message()).toBe("Recorded: Dry, Pothos, 10:00 · Recent taps couldn't be loaded");
    expect(look(card)).toEqual(marked('check', ['Dry'], '10:00:00'));
  });

  it.each([
    ['none when the page has no data-folded-through (row 2)', undefined, false],
    ['none when it is not a time (row 2)', 'soon', false],
    ['all when it is empty (row 3)', '', true],
    ['a tap later than it, compared as times (row 4)', '2026-12-31T16:59:59+00:00', true],
    ['not a tap at that time (row 5)', '2026-12-31T17:00:00+00:00', false],
    ['not a tap before it (row 5)', '2026-12-31T09:00:01-08:00', false],
  ])('%s', async (_name, foldedThrough, counts) => {
    const card = soilCard('pothos');
    await open(page(foldedThrough, card));
    at('09:00:00');
    await press(card, 'Watered');
    expect(look(card)).toEqual(marked('water', ['Watered'], '09:00:00'));
    // The same card on a reload.
    const again = soilCard('pothos');
    await open(page(foldedThrough, again));
    expect(look(again)).toEqual(counts ? marked('water', ['Watered'], '09:00:00') : OPEN);
  });

  it('not one that is over 24 hours old, folded or not (row 6)', async () => {
    await tapped('09:00:00', 'pothos', 'water');
    for (const [time, expected] of [
      ['09:00:00', marked('water', ['Watered'], '09:00:00')],
      ['09:00:01', OPEN],
    ] as const) {
      at(time, '2027-01-01');
      const card = soilCard('pothos');
      await open(page('', card));
      expect(look(card)).toEqual(expected);
    }
  });
});

describe('what a card shows', () => {
  it('the newest tap that counts, then the one before it as each is undone (rows 1 to 3)', async () => {
    await tapped('09:00:00', 'pothos', 'check', { obs: 'dry' });
    await tapped('09:01:00', 'pothos', 'water');
    const card = soilCard('pothos');
    await open(page('', card));
    expect(look(card)).toEqual(marked('water', ['Watered'], '09:01:00'));
    await press(card, 'Undo');
    expect(look(card)).toEqual(marked('check', ['Dry'], '09:00:00'));
    await press(card, 'Undo');
    expect(look(card)).toEqual(OPEN);
  });

  it('the newest still, when an older one is undone from the list (row 3)', async () => {
    await tapped('09:00:00', 'pothos', 'check', { obs: 'dry' });
    await tapped('09:01:00', 'pothos', 'water');
    const card = soilCard('pothos');
    await open(page('', card));
    await press(listed()[1], 'Undo');
    expect(look(card)).toEqual(marked('water', ['Watered'], '09:01:00'));
    await press(card, 'Undo');
    expect(look(card)).toEqual(OPEN);
  });

  it('a reading it has no button for, with no button highlighted (row 4)', async () => {
    await tapped('09:00:00', 'pothos', 'check', { obs: 'moist' });
    const card = soilCard('pothos');
    await open(page('', card));
    expect(look(card)).toEqual(marked('check', [], '09:00:00'));
  });

  it('only taps for its own plant, type and job, on every card that has them', async () => {
    const cards = [
      soilCard('pothos'),
      soilCard('pothos'),
      soilCard('fern'),
      doneCard('fern', 'fern-repot-2027'),
      doneCard('fern', 'fern-prune-2027'),
      h('li', {}, button('Fertilized', 'pothos', 'feed')),
    ];
    await open(page('', ...cards));
    at('09:00:00');
    await press(cards[0], 'Watered');
    await press(cards[3], 'Done');
    expect(cards.map(look)).toEqual([
      marked('water', ['Watered'], '09:00:00'),
      marked('water', ['Watered'], '09:00:00'),
      OPEN,
      marked('done', ['Done'], '09:00:01'),
      OPEN,
      OPEN,
    ]);
  });

  it('Undo last in the .taps row, or after the last tap button without one, naming the plant and the tap', async () => {
    const cards = [
      soilCard('pothos'),
      h('li', {}, ...doneCard('fern', 'fern-repot-2027').children, h('p', {}, 'a note')),
    ];
    cards[0].querySelector('.taps')!.append(h('span', {}, 'every week'));
    await open(page('', ...cards));
    at('09:00:00');
    await press(cards[0], 'Watered');
    await press(cards[1], 'Done');
    const undo = cards.map((card) => card.querySelector('[data-undo]')!);
    expect(cards[0].querySelector('.taps')!.children.at(-1)).toBe(undo[0]);
    expect(cards[1].children[1]).toBe(undo[1]);
    expect(undo.map((one) => one.getAttribute('aria-label'))).toEqual([
      'Undo: Watered, Pothos',
      'Undo: Done (fern-repot-2027), Boston fern',
    ]);
    expect(undo[0]).toMatchObject({ type: 'button', textContent: 'Undo' });
  });
});

describe('what happens when', () => {
  it('a tap is recorded: its card is marked and the message names it for 5 seconds (row 1)', async () => {
    const card = soilCard('fern');
    await open(page('', card));
    at('16:20:05');
    await press(card, 'Dry');
    expect(requests.at(-1)).toBe('{"plant":"fern","type":"check","obs":"dry"}');
    expect(look(card)).toEqual(marked('check', ['Dry'], '16:20:05'));
    expect(message()).toBe('Recorded: Dry, Boston fern, 16:20');
    vi.advanceTimersByTime(4999);
    expect(message()).not.toBe('');
    vi.advanceTimersByTime(1);
    expect(message()).toBe('');
  });

  it('a tap or an undo is refused: nothing changes and the message says why (rows 2 and 8)', async () => {
    await tapped('09:00:00', 'pothos', 'water');
    const card = soilCard('pothos');
    await open(page('', card));
    const before = look(card);
    // Undone in another tab, and then a Dry the server already has.
    await server('/plants/tap', { body: `{"plant":"pothos","type":"undo","of":"${stamp('09:00:00')}"}` });
    await press(card, 'Undo');
    expect(look(card)).toEqual(before);
    expect(message()).toBe('Not recorded: Undo: Watered, Pothos (it was already undone)');
    await tapped('09:05:00', 'pothos', 'check', { obs: 'dry' });
    await press(card, 'Dry');
    expect(look(card)).toEqual(before);
    expect(message()).toBe('Not recorded: Dry, pothos (it was already recorded, 2026-12-31 09:05)');
  });

  it('a tap or an undo gets no answer: nothing changes, and a reload shows the truth (rows 3 and 9)', async () => {
    await tapped('09:00:00', 'pothos', 'water');
    const card = soilCard('pothos');
    await open(page('', card));
    const before = look(card);
    vi.stubGlobal('fetch', noAnswer);
    await press(card, 'Dry');
    expect(look(card)).toEqual(before);
    expect(message()).toBe('No answer: Dry, pothos may have been recorded; reload the page to see');
    await press(card, 'Undo');
    expect(look(card)).toEqual(before);
    expect(message()).toBe('No answer: Undo: Watered, Pothos may have been recorded; reload the page to see');
    vi.stubGlobal('fetch', server);
    const again = soilCard('pothos');
    await open(page('', again));
    expect(look(again)).toMatchObject({ tapped: 'check', pressed: ['Dry'] });
  });

  it('the highlighted button is pressed: nothing is sent, and the message says when and how to go on (row 4)', async () => {
    await tapped('09:00:00', 'pothos', 'water');
    const card = soilCard('pothos');
    await open(page('', card));
    const before = [...requests];
    await press(card, 'Watered');
    expect(requests).toEqual(before);
    expect(look(card)).toEqual(marked('water', ['Watered'], '09:00:00'));
    expect(message()).toBe(
      'Already recorded: Watered, Pothos, Thu, Dec 31, 09:00. Undo takes it back; to log a new one, reload the page',
    );
  });

  it('a tap the page still lacks is undone: the card opens at once, and the message warns of a reload (row 5)', async () => {
    await tapped('09:00:00', 'pothos', 'water');
    const card = soilCard('pothos');
    await open(page(stamp('08:00:00'), card));
    await press(card, 'Undo');
    expect(requests.at(-1)).toBe(`{"plant":"pothos","type":"undo","of":"${stamp('09:00:00')}"}`);
    expect(look(card)).toEqual(OPEN);
    expect(message()).toBe('Undone: Watered, Pothos. A reload may show it done until the page is next updated');
    vi.advanceTimersByTime(60_000);
    expect(message()).not.toBe('');
  });

  it.each([
    ['it is already in the page (row 6)', stamp('09:00:00'), 'The card comes back the next time the page is updated'],
    ['the page does not say what it holds (row 7)', undefined, 'The page catches up the next time it is updated'],
  ])('a tap is undone from the list when %s', async (_name, foldedThrough, next) => {
    await tapped('09:00:00', 'pothos', 'water');
    await open(page(foldedThrough, soilCard('pothos')));
    await press(listed()[0], 'Undo');
    expect(requests.at(-1)).toBe(`{"plant":"pothos","type":"undo","of":"${stamp('09:00:00')}"}`);
    expect(message()).toBe(`Undone: Watered, Pothos. ${next}`);
  });

  it('the list arrives after a tap and an undo made here: both stay, in order of time (row 10)', async () => {
    await tapped('08:00:00', 'fern', 'water');
    let arrive = (): void => undefined;
    const cards = [soilCard('pothos'), soilCard('fern')];
    vi.stubGlobal('fetch', async (url: string, sent?: { body: string }) => {
      if (sent) return server(url, sent);
      // What the server held after both taps and before the undo.
      await new Promise<void>((resolve) => (arrive = resolve));
      const upToTheTaps = inbox.split('\n').slice(0, 3).join('\n');
      return { ok: true, json: async () => JSON.parse(JSON.stringify(listTaps(upToTheTaps, status, now))) };
    });
    await open(page('', ...cards));
    at('09:00:00');
    await press(cards[0], 'Dry');
    at('09:01:00');
    await press(cards[0], 'Watered');
    await press(cards[0], 'Undo');
    arrive();
    await settled();
    expect(cards.map(look)).toEqual([marked('check', ['Dry'], '09:00:00'), marked('water', ['Watered'], '08:00:00')]);
    expect(listed().map((line) => line.textContent.split(',')[0])).toEqual([
      'Pothos: Watered',
      'Pothos: Dry',
      'Boston fern: Watered',
    ]);
  });
});

describe('the list of recent taps', () => {
  it('has every tap, newest first, folded or not, with Undo on each that is not undone (row 11)', async () => {
    await tapped('22:00:00', 'house', 'photos', {}, '2026-12-30');
    const readings = ['bone_dry', 'dry', 'slightly_dry', 'moist', 'wet'];
    for (const [i, obs] of readings.entries()) await tapped(`09:00:0${i}`, 'pothos', 'check', { obs });
    await tapped('09:01:00', 'fern', 'feed');
    await tapped('09:02:00', 'fern', 'done', { item: 'fern-repot-2027' });
    await tapped('09:03:00', 'jars', 'refresh');
    await tapped('09:04:00', 'pothos', 'water');
    await tapped('09:05:00', 'pothos', 'undo', { of: stamp('09:04:00') });
    await open(page(stamp('09:02:00')));
    expect(listed().map((line) => line.textContent)).toEqual([
      'Pothos: Watered, Thu, Dec 31, 09:04 (undone)',
      'jars: Jars refreshed, Thu, Dec 31, 09:03 Undo',
      'Boston fern: Done (fern-repot-2027), Thu, Dec 31, 09:02 Undo',
      'Boston fern: Fertilized, Thu, Dec 31, 09:01 Undo',
      'Pothos: Still wet, Thu, Dec 31, 09:00 Undo',
      'Pothos: Moist, Thu, Dec 31, 09:00 Undo',
      'Pothos: Slightly dry, Thu, Dec 31, 09:00 Undo',
      'Pothos: Dry, Thu, Dec 31, 09:00 Undo',
      'Pothos: Bone dry, Thu, Dec 31, 09:00 Undo',
      'house: Photos sent, Wed, Dec 30, 22:00 Undo',
    ]);
    await press(listed()[1], 'Undo');
    expect(listed()[1].textContent).toBe('jars: Jars refreshed, Thu, Dec 31, 09:03 (undone)');
  });

  it('can be left off a page, whose cards are marked all the same', async () => {
    await tapped('09:00:00', 'pothos', 'water');
    const card = soilCard('pothos');
    await open(h('body', { 'data-folded-through': '' }, card, h('p', { id: 'tap-status' })));
    expect(look(card)).toEqual(marked('water', ['Watered'], '09:00:00'));
  });

  it('leaves its place empty when there is no tap', async () => {
    await open(page(''));
    expect(byId('recent-taps').children).toHaveLength(0);
  });
});

describe('on a page with no card and no place for the list, as /plants/log', () => {
  /** The board's own card. */
  const article = (heading: string | null, ...buttons: Element[]) =>
    h('article', {}, ...(heading === null ? [] : [h('h3', {}, heading)]), ...buttons);
  const line = { id: 'tap-status' };

  it('never asks for the recent taps, and records a tap as before', async () => {
    const card = article('Pothos', button('Watered', 'pothos', 'water'));
    await open(h('body', {}, h('p', line), button('Photos sent', 'house', 'photos'), card));
    at('16:20:05');
    await press(card, 'Watered');
    expect(message()).toBe('Recorded: Watered, Pothos, 16:20');
    await press(body, 'Photos sent');
    expect(message()).toBe('Recorded: Photos sent, house, 16:20');
    expect(requests).toEqual(['{"plant":"pothos","type":"water"}', '{"plant":"house","type":"photos"}']);
  });

  it('names the plant by its heading when a tap is refused or gets no answer', async () => {
    const card = article('Pothos', button('Watered', 'pothos', 'water'));
    await open(h('body', {}, h('p', line), card));
    vi.stubGlobal('fetch', async () => ({ ok: false, json: async () => ({ error: '<b>no</b>' }) }));
    await press(card, 'Watered');
    vi.advanceTimersByTime(60_000);
    expect(message()).toBe('Not recorded: Watered, Pothos (<b>no</b>)');
    vi.stubGlobal('fetch', noAnswer);
    await press(card, 'Watered');
    expect(message()).toBe('No answer: Watered, Pothos may have been recorded; check before tapping again');
  });

  it("keeps a slow tap's failure when a later tap is recorded first", async () => {
    const card = article(null, button('Fertilized', 'fern', 'feed'), button('Watered', 'pothos', 'water'));
    await open(h('body', {}, h('p', line), card));
    at('16:20:05');
    let fail = (_reason: Error): void => undefined;
    vi.stubGlobal('fetch', () => new Promise((_resolve, reject) => (fail = reject)));
    const slow = press(card, 'Fertilized');
    vi.stubGlobal('fetch', server);
    await press(card, 'Watered');
    expect(message()).toBe('Sending: Fertilized, fern · Recorded: Watered, Pothos, 16:20');
    fail(new TypeError('network'));
    await slow;
    vi.advanceTimersByTime(60_000);
    expect(message()).toBe('No answer: Fertilized, fern may have been recorded; check before tapping again');
  });

  it('adds a line for the message when the page has none', async () => {
    await open(h('body', {}, button('Watered', 'pothos', 'water')));
    await press(body, 'Watered');
    expect(body.children).toHaveLength(2);
    expect(body.children[1]).toMatchObject({ tag: 'p', role: 'status', style: { position: 'fixed' } });
    expect((body.children[1] as Element).textContent).toMatch(/^Recorded: Watered, Pothos/);
  });
});
