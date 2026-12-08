import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFetcher, createFetcherForTests, PACE_MS, PAGE_CAP, TIMEOUT_MS } from './skills/page-fetcher/fetcher.mjs';

// The page fetcher's fetch layer on a faked fetch and a faked clock: nothing leaves the machine.
// "G" labels are the price script's fetch rows (price-robots-test.mjs); "Settled:" marks a row
// whose expected answer changed in the merge, with the rule that decided it.

type Route = Response | Error | ((o: RequestInit) => Response | Promise<Response>);
type Result = { ok: boolean; word?: string; why?: string; url: string; final?: string; text?: string; cut?: boolean };

const NAME = 'steward-price-check';
const UA = 'steward-price-check/1.0 (household price watch)';
const RB = 'https://s.test/robots.txt';
const PG = 'https://s.test/p/1';
const PAGE = '<html><title>Shoe</title><p>9.99</p></html>';
const HTML = { 'content-type': 'text/html' };
const JSON_TYPE = { 'content-type': 'application/json' };

const R = (status: number, body = '', headers: HeadersInit = {}) =>
  new Response([204, 205, 304].includes(status) ? null : body, { status, headers });
const page = (body = PAGE) => R(200, body, HTML);
const moved = (to: string, status = 301) => R(status, '', { location: to });

function setup(routes: Record<string, Route>, timeoutMs = TIMEOUT_MS) {
  const calls: string[] = [];
  const opts: RequestInit[] = [];
  const sleeps: number[] = [];
  let clock = 0;
  const fetcher = createFetcherForTests(
    { name: NAME, userAgent: UA },
    {
      fetch: async (url: string, o: RequestInit) => {
        calls.push(url);
        opts.push(o);
        const route = routes[url];
        if (!route) return R(404);
        if (route instanceof Error) throw route;
        return typeof route === 'function' ? route(o) : route.clone();
      },
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
      timeoutMs,
    },
  );
  const get = (url: string) => fetcher.get(url) as Promise<Result>;
  return { get, calls, opts, sleeps, tick: (ms: number) => (clock += ms) };
}

// One fetch on fresh state; `then` asks more addresses after it and returns the last answer.
async function one(routes: Record<string, Route>, url = PG, ...then: string[]) {
  const s = setup(routes);
  let r = await s.get(url);
  for (const u of then) r = await s.get(u);
  return { r, ...s };
}

describe('the caller', () => {
  it('G v31-12 a name with a digit is refused at start', () => {
    expect(() => createFetcher({ name: 'bot2', userAgent: 'bot2/1.0' })).toThrow('letters, hyphens and underscores');
  });
  it('a user agent that does not start with the name is refused at start', () => {
    expect(() => createFetcher({ name: NAME, userAgent: 'Mozilla/5.0' })).toThrow('start with the name');
  });
  it('a second argument is refused at start, naming the test-only entry', () => {
    expect(() => createFetcher({ name: NAME, userAgent: UA }, {})).toThrow('createFetcherForTests');
  });
  it.each(['Claude-User', 'GPTBot'])("a crawler's name is refused at start: %s", (name) => {
    expect(() => createFetcher({ name, userAgent: `${name}/1.0` })).toThrow("a crawler's name");
  });
  it.each([
    ['the SKILL.md example', 'examplereader', 'ExampleReader/1.0 (what you read, how often)'],
    ['the bare name', NAME, NAME],
    ['a semicolon and a hyphen in the parenthesis', NAME, `${NAME} (prices; twice-weekly)`],
  ])('a user agent passes: %s', (_label, name, userAgent) => {
    expect(() => createFetcher({ name, userAgent })).not.toThrow();
  });
  it.each([
    ['an email', `${UA} ops@example.org`],
    ['a link', `${UA} https://example.org/bot`],
    ['a host', `${NAME}/1.0 (see www.example.com)`],
    ['a phone number', `${NAME}/1.0 (call 555 0100)`],
    ['words after the parenthesis', `${UA} more`],
  ])('a user agent with %s is refused at start', (_label, userAgent) => {
    expect(() => createFetcher({ name: NAME, userAgent })).toThrow('carries no contact address: name/version (plain words)');
  });
  describe('a fetcher from createFetcher', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });
    it('uses the global fetch, the real 5 s pace and the 20 s limit', async () => {
      vi.useFakeTimers();
      const calls: string[] = [];
      vi.stubGlobal('fetch', async (url: string) => {
        calls.push(url);
        if (url === RB) return R(404);
        throw new DOMException('timed out', 'TimeoutError');
      });
      const r = createFetcher({ name: NAME, userAgent: UA }).get(PG);
      await vi.advanceTimersByTimeAsync(PACE_MS - 1);
      expect(calls).toEqual([RB]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await r).toMatchObject({ word: 'FAULT', why: 'timed out after 20 s at s.test' });
      expect(calls).toEqual([RB, PG]);
    });
  });
  it('G fetch options: manual redirects, the caller\'s user agent and nothing else, a timeout signal', async () => {
    const { r, opts } = await one({ [RB]: R(404), [PG]: page() });
    expect(r.ok).toBe(true);
    expect(opts).toHaveLength(2);
    for (const o of opts) {
      expect(o.redirect).toBe('manual');
      expect(o.headers).toEqual({ 'user-agent': UA });
      expect(o.signal).toBeInstanceOf(AbortSignal);
    }
  });
});

describe('robots.txt fetch', () => {
  it.each([
    ['G pt2 robots 429 stops LATER', 429, 'LATER'],
    ['G robots 503 stops LATER', 503, 'LATER'],
    ['G pt2 robots 400 stops FAULT', 400, 'FAULT'],
    ['G robots 204 stops FAULT', 204, 'FAULT'],
    ['G robots 401 stops HOLD', 401, 'HOLD'],
  ])('%s, could not read robots.txt, one request', async (_label, status, word) => {
    const { r, calls } = await one({ [RB]: R(status) });
    expect(r).toMatchObject({ ok: false, word, why: `could not read robots.txt at s.test (HTTP ${status})` });
    expect(calls).toEqual([RB]);
  });

  it('G pt2 robots 206 stops FAULT', async () => {
    const { r } = await one({ [RB]: R(206, 'User-agent: *\nDisa') });
    expect(r).toMatchObject({ word: 'FAULT', why: 'could not read robots.txt at s.test (HTTP 206)' });
  });

  it('G pt2 robots 404 means no rules', async () => {
    expect((await one({ [RB]: R(404), [PG]: page() })).r).toMatchObject({ ok: true, text: PAGE });
  });

  it('G v31-1 a robots failure stops the site: the www twin is asked nothing', async () => {
    const { r, calls } = await one({ [RB]: R(429) }, PG, 'https://www.s.test/p/2');
    expect(r).toMatchObject({ word: 'LATER', why: expect.stringMatching(/^skipped: stopped earlier this run \(could not read robots\.txt/) });
    expect(calls).toEqual([RB]);
  });

  it('G a second address after a robots failure makes zero requests', async () => {
    const { r, calls } = await one({ [RB]: R(503) }, PG, 'https://s.test/p/2');
    expect(r.why).toMatch(/^skipped/);
    expect(calls).toHaveLength(1);
  });

  it('G pt6 a challenge page as robots.txt stops HOLD', async () => {
    const { r } = await one({ [RB]: R(200, '<html><title>Are you a robot?</title><div class=captcha>') });
    expect(r).toMatchObject({ word: 'HOLD', why: expect.stringContaining('robots.txt address returned a bot-check page, marker "are you a robot"') });
  });

  it('G pt6 a real robots file naming a captcha path still parses', async () => {
    expect((await one({ [RB]: R(200, 'User-agent: *\nDisallow: /captcha/\n'), [PG]: page() })).r.ok).toBe(true);
  });

  it('S 12 a web page at the robots address stops FAULT: did not return a robots file', async () => {
    const { r } = await one({ [RB]: R(200, '<!doctype html><p>Welcome</p>', HTML) });
    expect(r).toMatchObject({ word: 'FAULT', why: 'could not read robots.txt at s.test (robots.txt address did not return a robots file)' });
  });

  it('G pt13 a network error on robots.txt stops FAULT', async () => {
    const { r } = await one({ [RB]: new TypeError('fetch failed') });
    expect(r).toMatchObject({ word: 'FAULT', why: 'could not read robots.txt at s.test (connection failed (TypeError))' });
  });

  it('G robots timeout stops FAULT and the site', async () => {
    const timeout = () => {
      throw new DOMException('timed out', 'TimeoutError');
    };
    const { r, calls } = await one({ [RB]: timeout }, PG, 'https://s.test/p/2');
    expect(r).toMatchObject({ word: 'FAULT', why: expect.stringContaining('timed out after 20 s') });
    expect(calls).toHaveLength(1);
  });

  it('G pt10 a robots redirect to www is followed, spaced, and its rules apply', async () => {
    const { r, calls, sleeps } = await one({ [RB]: moved('https://www.s.test/robots.txt'), 'https://www.s.test/robots.txt': R(200, 'User-agent: *\nDisallow: /p/\n') });
    expect(r).toMatchObject({ word: 'NO', why: 'robots.txt at s.test disallows this page' });
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([PACE_MS]);
  });

  it('G pt10 a robots redirect to another site: MOVED, names the host, could not read, site not stopped', async () => {
    const s = setup({ [RB]: moved('https://cdn.other/robots.txt'), 'https://www.s.test/robots.txt': R(404), 'https://www.s.test/p': page() });
    expect(await s.get(PG)).toMatchObject({ word: 'MOVED', why: 'could not read robots.txt: redirect from s.test to cdn.other; not followed' });
    expect(await s.get('https://s.test/p/2')).toMatchObject({ word: 'MOVED' });
    expect((await s.get('https://www.s.test/p')).ok).toBe(true);
    expect(s.calls).toEqual([RB, 'https://www.s.test/robots.txt', 'https://www.s.test/p']);
  });

  // Settled: the price script blocked only that address; a FAULT stops the site, as every stop but GONE, MOVED and a disallow does.
  it('G v33-10 a robots redirect to http stops FAULT and the site', async () => {
    const { r, calls } = await one({ [RB]: moved('http://s.test/robots.txt') }, PG, 'https://www.s.test/p');
    expect(r).toMatchObject({ word: 'FAULT', why: expect.stringContaining('stopped earlier this run (could not read robots.txt: redirect at s.test leaves https') });
    expect(calls).toHaveLength(1);
  });

  it('G a robots redirect to its own address stops at once (round 1, design D1)', async () => {
    const { r, calls } = await one({ [RB]: moved(RB) });
    expect(r).toMatchObject({ word: 'FAULT', why: 'could not read robots.txt at s.test (redirect loop)' });
    expect(calls).toEqual([RB]);
  });

  it('round 1, testing T3: a robots body of exactly the cap is read whole, its last line kept', async () => {
    const head = 'User-agent: *\n#';
    const last = '\nDisallow: /p/';
    const text = head + 'x'.repeat(500 * 1024 - head.length - last.length) + last;
    expect(Buffer.byteLength(text)).toBe(500 * 1024);
    expect((await one({ [RB]: R(200, text), [PG]: page() })).r.word).toBe('NO');
  });

  it('a robots 3xx with no Location stops FAULT', async () => {
    expect((await one({ [RB]: R(302) })).r).toMatchObject({ word: 'FAULT', why: 'could not read robots.txt at s.test (HTTP 302)' });
  });

  const chain = (n: number, last: Response) =>
    Object.fromEntries([
      [RB, moved('/r1')],
      ...Array.from({ length: n - 1 }, (_, i) => [`https://s.test/r${i + 1}`, moved(`/r${i + 2}`)]),
      [`https://s.test/r${n}`, last],
    ]);

  it('G v33-10 five robots redirects are followed', async () => {
    const { r, calls } = await one(chain(5, R(200, 'User-agent: *\nDisallow: /p/\n')));
    expect(r.word).toBe('NO');
    expect(calls).toHaveLength(6);
  });

  it('G v33-10 a sixth robots redirect is not followed', async () => {
    const { r, calls } = await one(chain(5, moved('/r6')));
    expect(r).toMatchObject({ word: 'FAULT', why: 'could not read robots.txt at s.test (redirected more than 5 times)' });
    expect(calls).toHaveLength(6);
  });

  it('G v33-6 robots.txt cut at the cap with no line break stops FAULT', async () => {
    const { r, calls } = await one({ [RB]: R(200, 'User-agent: * Disallow: /' + 'x'.repeat(600 * 1024)), [PG]: page() });
    expect(r).toMatchObject({ word: 'FAULT', why: 'could not read robots.txt at s.test (cut at 500 KiB with no line break)' });
    expect(calls).toHaveLength(1);
  });

  // Settled: the price script tested the raw robots body for markers, so a marker inside a tag
  // counted; the research reader tests the visible text (its row 3, "script tag alone is not a
  // challenge"), as the module does. This page still stops, now as FAULT: cut with no line break.
  it('G v33-6 a one-line challenge page past the cap still stops the site', async () => {
    const { r, calls } = await one({ [RB]: R(200, '<html><div class=captcha>' + 'x'.repeat(600 * 1024)) }, PG, 'https://s.test/p/2');
    expect(r).toMatchObject({ word: 'FAULT', why: 'skipped: stopped earlier this run (could not read robots.txt at s.test (cut at 500 KiB with no line break))' });
    expect(calls).toHaveLength(1);
  });

  it('a one-line challenge page past the cap with a marker in its visible text stops HOLD', async () => {
    const { r } = await one({ [RB]: R(200, '<html><div>captcha</div>' + 'x'.repeat(600 * 1024)) });
    expect(r.word).toBe('HOLD');
  });

  it('G pt16 robots.txt is read to 500 KiB: a rule past the cap is unread', async () => {
    const { r } = await one({ [RB]: R(200, 'User-agent: *\nDisallow: /p/\n' + '#'.repeat(600 * 1024) + '\nAllow: /p/\n') });
    expect(r.word).toBe('NO');
  });

  it('G v31-11 robots.txt cut at the cap drops its half last line', async () => {
    const cap = 500 * 1024;
    const head = 'User-agent: *\n#';
    const line = 'Disallow: /';
    const text = head + 'x'.repeat(cap - head.length - 1 - line.length) + '\n' + line + 'private-area\n';
    expect((await one({ [RB]: R(200, text), [PG]: page() })).r.ok).toBe(true);
  });

  it('a robots disallow ends that page only: the next page on the site is fetched', async () => {
    const s = setup({ [RB]: R(200, 'User-agent: *\nDisallow: /p/\n'), 'https://s.test/q': page() });
    expect(await s.get(PG)).toMatchObject({ word: 'NO' });
    expect((await s.get('https://s.test/q')).ok).toBe(true);
  });

  it('G fetch-level escaped path obeys the rule', async () => {
    const { r, calls } = await one({ [RB]: R(200, 'User-agent: *\nDisallow: /cart\n') }, 'https://s.test/%63art');
    expect(r.word).toBe('NO');
    expect(calls).toHaveLength(1);
  });

  it('a robots file too costly to evaluate stops FAULT', async () => {
    const rules = 'User-agent: *\n' + ('Disallow: /*' + 'a'.repeat(1500) + 'b\n').repeat(8);
    const { r } = await one({ [RB]: R(200, rules) }, 'https://s.test/' + 'a'.repeat(4000));
    expect(r).toMatchObject({ word: 'FAULT', why: 'robots.txt at s.test is too costly to evaluate; cannot confirm access' });
  });
});

describe('our own gateway', () => {
  const refusal = { error: 'blocked_by_policy', message: 'Blocked by policy rule', rule_name: 'deny', dashboard_url: 'http://localhost/x' };
  const gw = (body: object, status = 403, headers: HeadersInit = JSON_TYPE) => R(status, JSON.stringify(body), headers);

  it("G v31-4 a gateway refusal of robots.txt is the gateway's, FAULT, and the site stops", async () => {
    const { r, calls } = await one({ [RB]: gw(refusal) }, PG, 'https://s.test/p/2');
    expect(r).toMatchObject({ word: 'FAULT', why: expect.stringContaining("our own gateway refused; not the site's answer") });
    expect(calls).toHaveLength(1);
  });

  it('G v33-8 a gateway 401 with connect_url on the page is FAULT, and the site stops', async () => {
    const { r, calls } = await one({ [RB]: R(404), [PG]: gw({ error: 'app_not_connected', connect_url: 'http://localhost/c' }, 401) }, PG, 'https://s.test/p/2');
    expect(r).toMatchObject({ word: 'FAULT', why: "skipped: stopped earlier this run (our own gateway refused s.test; not the site's answer)" });
    expect(calls).toHaveLength(2);
  });

  // Key names as the gateway sends them, values made up: 1.42 as probed live (2026-12-04), 2.20.0 as read in its source.
  it.each([
    ['the live 1.42 policy block', { error: 'blocked_by_policy', message: 'Blocked by policy', dashboard_url: 'http://localhost/x' }],
    ["2.20.0's default-policy block", { error: 'blocked_by_default_policy', dashboard_url: 'http://localhost/x' }],
  ])("%s is our gateway's: FAULT at robots.txt and at the page", async (_label, body) => {
    expect((await one({ [RB]: gw(body) })).r).toMatchObject({ word: 'FAULT', why: "could not read robots.txt at s.test (our own gateway refused; not the site's answer)" });
    expect((await one({ [RB]: R(404), [PG]: gw(body) })).r).toMatchObject({ word: 'FAULT', why: "our own gateway refused s.test; not the site's answer" });
  });

  it("G v31-4 a site's 403 page saying blocked_by_policy is the site's NO", async () => {
    expect((await one({ [RB]: R(404), [PG]: R(403, '<p>bad credentials, blocked_by_policy</p>', HTML) })).r).toMatchObject({ word: 'NO', why: 's.test answered 403' });
  });

  it('G v33-8 the gateway shape served as text/html is the site', async () => {
    expect((await one({ [RB]: R(404), [PG]: gw(refusal, 403, HTML) })).r.word).toBe('NO');
  });

  it("G v32-2 gateway JSON on a 200 or a 429 is the site's answer", async () => {
    expect((await one({ [RB]: R(404), [PG]: gw(refusal, 200) })).r.ok).toBe(true);
    expect((await one({ [RB]: R(404), [PG]: gw(refusal, 429) })).r.word).toBe('LATER');
  });

  // Settled: the price script also asked for a known error value and a message; one gateway-only key is now enough (the research reader's test).
  it('G v32-2 gateway JSON with an unknown error value or no message is the gateway', async () => {
    expect((await one({ [RB]: R(404), [PG]: gw({ ...refusal, error: 'nope' }) })).r.why).toMatch(/our own gateway/);
    expect((await one({ [RB]: R(404), [PG]: gw({ error: 'blocked_by_policy', dashboard_url: 'u' }) })).r.why).toMatch(/our own gateway/);
  });
});

describe('page answers', () => {
  it('G pt14 a 451 stops NO, and the site gets no more requests this run', async () => {
    const { r, calls } = await one({ [RB]: R(404), [PG]: R(451), 'https://s.test/p/2': page() }, PG, 'https://s.test/p/2');
    expect(r).toMatchObject({ word: 'NO', why: 'skipped: stopped earlier this run (s.test answered 451)' });
    expect(calls).toHaveLength(2);
  });

  it('G pt14 a 404 is GONE and does not stop the site', async () => {
    const s = setup({ [RB]: R(404), [PG]: R(404), 'https://s.test/p/2': page() });
    expect(await s.get(PG)).toMatchObject({ word: 'GONE', why: 's.test answered 404' });
    expect((await s.get('https://s.test/p/2')).ok).toBe(true);
  });

  it('G v31-2 a 404 mentioning captcha is GONE, not a bot check, and the site goes on', async () => {
    const s = setup({ [RB]: R(404), [PG]: R(404, 'captcha'), 'https://s.test/p/2': page() });
    expect(await s.get(PG)).toMatchObject({ word: 'GONE' });
    expect((await s.get('https://s.test/p/2')).ok).toBe(true);
  });

  // Settled: the price script read other 2xx as "could not read" with no stop; the status map makes a 206 LATER.
  it('G v31-12 a page 206 is not loaded: LATER', async () => {
    expect((await one({ [RB]: R(404), [PG]: R(206, PAGE) })).r.word).toBe('LATER');
  });

  it('G stop on www also skips the bare name', async () => {
    const { r, calls } = await one({ 'https://www.s.test/robots.txt': R(404), 'https://www.s.test/p': R(403) }, 'https://www.s.test/p', PG);
    expect(r.why).toMatch(/^skipped/);
    expect(calls).toHaveLength(2);
  });

  it('G pt13 a network error on the page stops FAULT and the site', async () => {
    const { r, calls } = await one({ [RB]: R(404), [PG]: new TypeError('fetch failed') }, PG, 'https://s.test/p/2');
    expect(r).toMatchObject({ word: 'FAULT', why: 'skipped: stopped earlier this run (connection failed (TypeError) at s.test)' });
    expect(calls).toHaveLength(2);
  });

  it('G v33-10 a body that fails partway stops FAULT and the site', async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('<html>'));
            c.error(new TypeError('terminated'));
          },
        }),
        { status: 200 },
      );
    const { r, calls } = await one({ [RB]: R(404), [PG]: broken }, PG, 'https://s.test/p/2');
    expect(r).toMatchObject({ word: 'FAULT', why: expect.stringContaining('connection failed (TypeError) at s.test') });
    expect(calls).toHaveLength(2);
  });

  it('G pt16 a page that never answers times out: FAULT, and the site stops', async () => {
    const never = (o: RequestInit) => new Promise<Response>((_, no) => o.signal!.addEventListener('abort', () => no(o.signal!.reason)));
    const s = setup({ [RB]: R(404), [PG]: never }, 200);
    const t0 = Date.now();
    expect(await s.get(PG)).toMatchObject({ word: 'FAULT', why: 'timed out after 0.2 s at s.test' });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect((await s.get('https://s.test/p/2')).why).toMatch(/^skipped/);
    expect(s.calls).toHaveLength(2);
  });

  it('a body that stalls after its headers ends at the limit: real fetch against a local server', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/robots.txt') return void res.writeHead(404).end();
      res.writeHead(200, HTML);
      res.flushHeaders(); // and then nothing
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let headers = false; // the page's fetch resolved: the stall is in the body read, not before it
    const local = async (url: string, o: RequestInit) => {
      const res = await fetch(url.replace('https://s.test', base), o);
      if (url === PG) headers = true;
      return res;
    };
    try {
      const fetcher = createFetcherForTests({ name: NAME, userAgent: UA }, { fetch: local, now: Date.now, sleep: async () => {}, timeoutMs: 300 });
      const t0 = Date.now();
      expect(await fetcher.get(PG)).toMatchObject({ word: 'FAULT', why: 'timed out after 0.3 s at s.test' });
      expect(headers).toBe(true);
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('a failed connection names its error code', async () => {
    const reset = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    expect((await one({ [RB]: R(404), [PG]: reset })).r.why).toBe('connection failed (ECONNRESET) at s.test');
  });

  it('G the page body is read to 5 MiB and says it was cut', async () => {
    const { r } = await one({ [RB]: R(404), [PG]: () => R(200, PAGE + 'x'.repeat(6 * 1024 * 1024)) });
    expect(r).toMatchObject({ ok: true, cut: true });
    expect(r.text).toHaveLength(PAGE_CAP);
  });

  // Settled: the price script ran this test only when its price parser found nothing; the module has no price parser, so every short 200 page is tested.
  it('G a 200 page with a captcha stops HOLD, names our marker, and the site', async () => {
    const { r, calls } = await one({ [RB]: R(404), [PG]: R(200, '<html>Please solve the CAPTCHA</html>', HTML) }, PG, 'https://s.test/p/2');
    expect(r).toMatchObject({ word: 'HOLD', why: 'skipped: stopped earlier this run (s.test answered with a bot-check page, marker "captcha")' });
    expect(calls).toHaveLength(2);
  });

  it('Fathom 4 a bot-check page behind an unclosed comment stops HOLD', async () => {
    const { r } = await one({ [RB]: R(404), [PG]: page('<!--\n<p>captcha</p>') });
    expect(r).toMatchObject({ word: 'HOLD', why: 's.test answered with a bot-check page, marker "captcha"' });
  });

  it('G v31-2 a reCAPTCHA script on a page is not a bot check', async () => {
    expect((await one({ [RB]: R(404), [PG]: page(PAGE + '<script src="https://www.google.com/recaptcha/api.js"></script>') })).r.ok).toBe(true);
  });

  it('a page that is not html is tested on its raw text', async () => {
    const { r } = await one({ [RB]: R(404), [PG]: R(200, 'a<b Please solve the CAPTCHA>', { 'content-type': 'text/plain' }) });
    expect(r).toMatchObject({ word: 'HOLD', why: 's.test answered with a bot-check page, marker "captcha"' });
  });

  it('a body over the cap whose cancel fails is still read', async () => {
    const big = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(PAGE_CAP + 1));
          },
          cancel() {
            throw new Error('cancel failed');
          },
        }),
        { status: 200 },
      );
    const unhandled: unknown[] = [];
    const listen = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', listen);
    try {
      expect((await one({ [RB]: R(404), [PG]: big })).r).toMatchObject({ ok: true, cut: true });
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', listen);
    }
    expect(unhandled).toEqual([]);
  });

  it('S 3 an html page is tested on its visible text: a marker in a script address is not a stop', async () => {
    expect((await one({ [RB]: R(404), [PG]: page('<html><script src="/captcha.js"></script><p>Shoe</p></html>') })).r.ok).toBe(true);
  });

  it('G v33-10 a page with only the reCAPTCHA tag is not a stop', async () => {
    expect((await one({ [RB]: R(404), [PG]: page('<div class="g-recaptcha"></div><script src="https://www.google.com/recaptcha/api.js"></script>') })).r.ok).toBe(true);
  });
});

describe('redirects', () => {
  it('G v33-4 a followed redirect reports where it ended', async () => {
    expect((await one({ [RB]: R(404), [PG]: moved('/p/2'), 'https://s.test/p/2': page() })).r).toMatchObject({ ok: true, url: PG, final: 'https://s.test/p/2' });
  });

  it('G v33-4 no redirect, no final address', async () => {
    expect((await one({ [RB]: R(404), [PG]: page() })).r).not.toHaveProperty('final');
  });

  it('the final address is reported when the chain ends in a refusal', async () => {
    expect((await one({ [RB]: R(404), [PG]: moved('/p/2'), 'https://s.test/p/2': R(403) })).r).toMatchObject({ word: 'NO', url: PG, final: 'https://s.test/p/2' });
  });

  it('the final address is reported when the chain ends in an error', async () => {
    const { r } = await one({ [RB]: R(404), [PG]: moved('/p/2'), 'https://s.test/p/2': new TypeError('fetch failed') });
    expect(r).toMatchObject({ word: 'FAULT', final: 'https://s.test/p/2' });
  });

  // Settled: the price script called a 3xx with no Location an error; the status map makes it HOLD.
  it.each([
    ['G pt8 no Location', R(302)],
    ['G pt8 an empty Location', R(302, '', { location: '' })],
  ])('%s: HOLD, no further request', async (_label, answer) => {
    const { r, calls } = await one({ [RB]: R(404), [PG]: answer });
    expect(r.word).toBe('HOLD');
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['G pt8 an unparseable Location', moved('http://['), 's.test sent a Location that does not parse; not followed'],
    ['G pt9 https to http', moved('http://s.test/p/1'), 'redirect at s.test leaves https; not followed'],
    ['a Location with credentials', moved('https://u:p@s.test/p/2'), 'redirect at s.test carries credentials; not followed'],
    ['two Location headers', R(302, '', new Headers([['location', '/a'], ['location', '/b']])), 's.test sent two Location headers; not followed'],
    ['G a redirect to itself', moved(PG), 'redirect loop at s.test; not followed'],
  ])('%s: FAULT, no further request, and the site stops', async (_label, answer, why) => {
    const { r, calls } = await one({ [RB]: R(404), [PG]: answer }, PG, 'https://s.test/p/2');
    expect(r).toMatchObject({ word: 'FAULT', why: `skipped: stopped earlier this run (${why})` });
    expect(calls).toHaveLength(2);
  });

  it('G pt14 more than 3 page redirects stop FAULT', async () => {
    const hops = Object.fromEntries([1, 2, 3, 4].map((i) => [`https://s.test/p/${i}`, moved(`/p/${i + 1}`)]));
    const { r, calls } = await one({ [RB]: R(404), ...hops });
    expect(r).toMatchObject({ word: 'FAULT', why: 'more than 3 redirects at s.test; not followed', final: 'https://s.test/p/4' });
    expect(calls).toHaveLength(5);
  });

  it('G a redirect to another site is MOVED, names the host, sends nothing there, and the site goes on', async () => {
    const s = setup({ [RB]: R(404), [PG]: moved('https://other.test/p', 302), 'https://s.test/p/2': page() });
    expect(await s.get(PG)).toMatchObject({ word: 'MOVED', why: 'redirect from s.test to other.test; not followed' });
    expect((await s.get('https://s.test/p/2')).ok).toBe(true);
    expect(s.calls.some((c) => c.includes('other.test'))).toBe(false);
  });

  it('G pt11 bare to www reads the www robots file', async () => {
    const { r, calls } = await one({ [RB]: R(404), [PG]: moved('https://www.s.test/p/1'), 'https://www.s.test/robots.txt': R(404), 'https://www.s.test/p/1': page() });
    expect(r.ok).toBe(true);
    expect(calls).toEqual([RB, PG, 'https://www.s.test/robots.txt', 'https://www.s.test/p/1']);
  });

  it('G bare to www: a www robots disallow is obeyed', async () => {
    const { r, calls } = await one({ [RB]: R(404), [PG]: moved('https://www.s.test/p/1'), 'https://www.s.test/robots.txt': R(200, 'User-agent: *\nDisallow: /p/\n') });
    expect(r).toMatchObject({ word: 'NO', final: 'https://www.s.test/p/1' });
    expect(calls).toHaveLength(3);
  });

  it('G v33-7 a long site-written host in a robots redirect is cut', async () => {
    const { r } = await one({ [RB]: moved('https://' + 'a'.repeat(3000) + '.other/robots.txt') });
    expect(r.word).toBe('MOVED');
    expect(r.why!.length).toBeLessThan(200);
  });

  it('G v33-7 a long site-written host in a page redirect is cut', async () => {
    const { r } = await one({ [RB]: R(404), [PG]: moved('https://' + 'b'.repeat(3000) + '.other/p') });
    expect(r.word).toBe('MOVED');
    expect(r.why!.length).toBeLessThan(200);
  });
});

describe('one request at a time', () => {
  it('round 1, reliability R1: a call that throws does not fail the calls after it', async () => {
    // A fetch that breaks its contract (no Response) throws outside every check the module makes.
    const broken = () => ({}) as Response;
    const s = setup({ 'https://a.test/robots.txt': broken, 'https://b.test/robots.txt': R(404), 'https://b.test/p': page() });
    await expect(s.get('https://a.test/p')).rejects.toThrow();
    expect((await s.get('https://b.test/p')).ok).toBe(true);
  });
});

describe('addresses', () => {
  it.each([
    ['G pt9 an http start', 'http://s.test/p/1', 'not https; not fetched'],
    ['an address with credentials', 'https://u:p@s.test/p', 'address carries credentials; not fetched'],
    ['an address that does not parse', 'not a url', 'address does not parse; not fetched'],
  ])('%s is refused with no request', async (_label, url, why) => {
    const { r, calls } = await one({}, url);
    expect(r).toMatchObject({ word: 'FAULT', why });
    expect(calls).toHaveLength(0);
  });

  it('an address refused before any request leaves its site open: the https address is fetched', async () => {
    expect((await one({ [RB]: R(404), [PG]: page() }, 'http://s.test/p/1', PG)).r.ok).toBe(true);
  });

  it('G pt11 a host named constructor is not pre-stopped', async () => {
    expect((await one({ 'https://constructor/robots.txt': R(404), 'https://constructor/p': page() }, 'https://constructor/p')).r.ok).toBe(true);
  });
});

describe('spacing', () => {
  it('G pt11 the robots fetch is paced too: the page waits our spacing after it', async () => {
    const { sleeps } = await one({ [RB]: R(404), [PG]: page() });
    expect(sleeps).toEqual([PACE_MS]);
  });

  it('G v31-10 the spacing counts from the end of the previous answer', async () => {
    let s: ReturnType<typeof setup>;
    const slow = () => {
      s.tick(300);
      return R(404);
    };
    s = setup({ [RB]: slow, [PG]: page() });
    await s.get(PG);
    expect(s.sleeps).toEqual([PACE_MS]);
  });

  it('G pt11 two calls at once: one robots fetch, every request spaced', async () => {
    const s = setup({ [RB]: R(404), [PG]: page(), 'https://s.test/p/2': page() });
    await Promise.all([s.get(PG), s.get('https://s.test/p/2')]);
    expect(s.calls).toEqual([RB, PG, 'https://s.test/p/2']);
    expect(s.sleeps).toEqual([PACE_MS, PACE_MS]);
  });

  it('S 10 a crawl-delay longer than our spacing is waited', async () => {
    const s = setup({ [RB]: R(200, 'User-agent: *\nCrawl-delay: 12\n'), [PG]: page(), 'https://s.test/p/2': page() });
    await s.get(PG);
    await s.get('https://s.test/p/2');
    expect(s.sleeps).toEqual([12000, 12000]);
  });

  it('Fathom 5 a crawl-delay asked at www holds at the bare host too, and back', async () => {
    const W = 'https://www.s.test';
    const s = setup({ [W + '/robots.txt']: R(200, 'User-agent: *\nCrawl-delay: 20\n'), [W + '/p']: page(), 'https://s.test/p': page(), [W + '/q']: page() });
    for (const u of [W + '/p', 'https://s.test/p', W + '/q']) expect((await s.get(u)).ok).toBe(true);
    expect(s.calls).toEqual([W + '/robots.txt', W + '/p', RB, 'https://s.test/p', W + '/q']);
    expect(s.sleeps).toEqual([20000, 20000, 20000, 20000]);
  });

  it('S 10 a crawl-delay shorter than our spacing: our spacing', async () => {
    const s = setup({ [RB]: R(200, 'User-agent: *\nCrawl-delay: 1\n'), [PG]: page(), 'https://s.test/p/2': page() });
    await s.get(PG);
    await s.get('https://s.test/p/2');
    expect(s.sleeps).toEqual([PACE_MS, PACE_MS]);
  });

  it('S 10 a crawl-delay of exactly 30 s is waited', async () => {
    const { r, sleeps } = await one({ [RB]: R(200, 'User-agent: *\nCrawl-delay: 30\n'), [PG]: page() });
    expect(r.ok).toBe(true);
    expect(sleeps).toEqual([30000]);
  });

  // Settled: the research reader waited 30 s for a longer delay; decision 7 stops the site with HOLD.
  it('S 10 a crawl-delay over 30 s stops HOLD with no page request', async () => {
    const { r, calls } = await one({ [RB]: R(200, 'User-agent: *\nCrawl-delay: 45\n') }, PG, 'https://s.test/p/2');
    expect(r).toMatchObject({ word: 'HOLD', why: 'skipped: stopped earlier this run (robots.txt at s.test asks a crawl-delay over 30 s)' });
    expect(calls).toEqual([RB]);
  });
});
