/**
 * The page's script against a stand-in document: what it sends, and what it
 * says when the answer comes back or doesn't.
 */
import { beforeAll, expect, it, vi } from 'vitest';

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

it("posts the button's tap with the page's own Origin kept, and shows the time it was recorded", async () => {
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ts: '2026-12-19T16:20:05-08:00' }) }));
  vi.stubGlobal('fetch', fetch);
  await click();
  expect(fetch).toHaveBeenCalledWith('/plants/tap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    referrerPolicy: 'same-origin',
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
