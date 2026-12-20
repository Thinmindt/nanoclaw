/**
 * The page's script against a stand-in document: what it sends, and what it
 * says when the answer comes back or doesn't.
 */
import { beforeAll, expect, it, vi } from 'vitest';

const tapStatus = { textContent: '' };
let click: () => Promise<void>;
const button = {
  dataset: { plant: 'pothos', type: 'water' },
  textContent: 'Watered',
  closest: () => ({ querySelector: () => ({ textContent: 'Pothos' }) }),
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
