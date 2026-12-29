/**
 * The page's script against a stand-in document: what it sends, and what it
 * says when the answer comes back or doesn't.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tapStatus = { textContent: '' };
let click: () => Promise<void>;
const card = { querySelector: () => ({ textContent: 'Pothos' }) };
const button = {
  dataset: { plant: 'pothos', type: 'water' } as Record<string, string>,
  textContent: 'Watered',
  closest: (): typeof card | null => card,
  addEventListener: (_event: string, listener: () => Promise<void>) => (click = listener),
};

beforeAll(async () => {
  vi.stubGlobal('document', { getElementById: () => tapStatus, querySelectorAll: () => [button] });
  await import('./plant-taps.js');
});

it("posts the button's tap and shows the time it was recorded", async () => {
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ts: '2026-12-19T16:20:05-08:00' }) }));
  vi.stubGlobal('fetch', fetch);
  await click();
  expect(fetch).toHaveBeenCalledWith('/plants/tap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"plant":"pothos","type":"water"}',
  });
  expect(tapStatus.textContent).toBe('Recorded: Watered, Pothos, 16:20');
});

it('names the house for a button outside any card', async () => {
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ts: '2026-12-19T16:20:05-08:00' }) }));
  vi.stubGlobal('fetch', fetch);
  Object.assign(button, {
    dataset: { plant: 'house', type: 'photos' },
    textContent: 'Photos sent',
    closest: () => null,
  });
  try {
    await click();
  } finally {
    Object.assign(button, { dataset: { plant: 'pothos', type: 'water' }, textContent: 'Watered', closest: () => card });
  }
  expect(fetch).toHaveBeenCalledWith(
    '/plants/tap',
    expect.objectContaining({ body: '{"plant":"house","type":"photos"}' }),
  );
  expect(tapStatus.textContent).toBe('Recorded: Photos sent, house, 16:20');
});

it("shows the server's reason when it refuses the tap", async () => {
  const error = 'plants/inbox.jsonl does not exist, and this server never creates it';
  vi.stubGlobal('fetch', async () => ({ ok: false, json: async () => ({ error }) }));
  await click();
  expect(tapStatus.textContent).toBe(`Not recorded: Watered, Pothos (${error})`);
});

it('says the tap may have been recorded when no answer comes back', async () => {
  vi.stubGlobal('fetch', async () => Promise.reject(new TypeError('network')));
  await click();
  expect(tapStatus.textContent).toBe('No answer: Watered, Pothos may have been recorded; check before tapping again');
});

describe('on a page with no #tap-status and no card heading', () => {
  interface Line {
    textContent: string;
    style: Record<string, string>;
  }
  let shown: Line[];
  let clicks: (() => Promise<void>)[];
  const RECORDED = { ok: true, json: async () => ({ ts: '2026-12-19T16:20:05-08:00' }) };
  const REFUSED = { ok: false, json: async () => ({ error: '<b>no</b>' }) };

  beforeEach(async () => {
    vi.useFakeTimers();
    shown = [];
    clicks = [];
    const row = (dataset: Record<string, string>, textContent: string, inArticle: boolean) => ({
      dataset,
      textContent,
      closest: () => (inArticle ? { querySelector: () => null } : null),
      addEventListener: (_event: string, listener: () => Promise<void>) => clicks.push(listener),
    });
    vi.stubGlobal('document', {
      getElementById: () => null,
      createElement: (): Line => ({ textContent: '', style: {} }),
      body: { append: (line: Line) => shown.push(line) },
      querySelectorAll: () => [
        row({ plant: 'fern', type: 'feed' }, 'Fertilized', true),
        row({ plant: 'pothos', type: 'water' }, 'Watered', false),
        row({ plant: 'pothos', type: 'check', obs: 'wet' }, 'Still wet', false),
      ],
    });
    vi.resetModules();
    await import('./plant-taps.js');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('adds one line for the message, names the plant by its id, and clears "Recorded" after 5 seconds', async () => {
    vi.stubGlobal('fetch', async () => RECORDED);
    await clicks[0]();
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ role: 'status', style: { position: 'fixed' } });
    expect(shown[0].textContent).toBe('Recorded: Fertilized, fern, 16:20');
    vi.advanceTimersByTime(4999);
    expect(shown[0].textContent).not.toBe('');
    vi.advanceTimersByTime(1);
    expect(shown[0].textContent).toBe('');
  });

  it("sends a check button's reading", async () => {
    const fetch = vi.fn(async () => RECORDED);
    vi.stubGlobal('fetch', fetch);
    await clicks[2]();
    expect(fetch).toHaveBeenCalledWith(
      '/plants/tap',
      expect.objectContaining({ body: '{"plant":"pothos","type":"check","obs":"wet"}' }),
    );
  });

  it('keeps a refusal, as the text the server sent, until the next tap', async () => {
    vi.stubGlobal('fetch', async () => REFUSED);
    await clicks[0]();
    vi.advanceTimersByTime(60_000);
    expect(shown[0].textContent).toBe('Not recorded: Fertilized, fern (<b>no</b>)');
    vi.stubGlobal('fetch', async () => RECORDED);
    await clicks[1]();
    expect(shown[0].textContent).toBe('Recorded: Watered, pothos, 16:20');
  });

  it("keeps a slow tap's failure when a later tap is recorded first", async () => {
    let fail = (_reason: Error): void => undefined;
    vi.stubGlobal('fetch', () => new Promise((_resolve, reject) => (fail = reject)));
    const slow = clicks[0]();
    vi.stubGlobal('fetch', async () => RECORDED);
    await clicks[1]();
    expect(shown[0].textContent).toBe('Sending: Fertilized, fern · Recorded: Watered, pothos, 16:20');
    fail(new TypeError('network'));
    await slow;
    vi.advanceTimersByTime(60_000);
    expect(shown[0].textContent).toBe('No answer: Fertilized, fern may have been recorded; check before tapping again');
  });
});
