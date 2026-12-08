// The page fetcher: one polite GET at a time, robots.txt before every request, and a stop word
// instead of a workaround. The decisions are in rules.mjs; this file does the requests.
// Usage and the stop words: SKILL.md beside this file.
import {
  botCheck,
  checkRobots,
  CRAWLERS,
  htmlText,
  isOurGateway,
  isRobotsFile,
  pageStatus,
  parseRobots,
  plainHost,
  robotsBotCheck,
  robotsStatus,
} from './rules.mjs';

export const PACE_MS = 5000; // between two requests to one site, from the end of the first
export const TIMEOUT_MS = 20000; // per request, body included
export const ROBOTS_CAP = 500 * 1024;
export const PAGE_CAP = 5 * 1024 * 1024;
export const ROBOTS_REDIRECTS = 5;
export const PAGE_REDIRECTS = 3;
export const CRAWL_DELAY_CEILING_S = 30;

// A site is its host with a leading "www." dropped: pacing and stops are kept per site.
const site = (host) => host.replace(/^www\./, '');

// Where a redirect may go: the same site, over https, with no credentials.
function redirectTarget(location, from) {
  const here = plainHost(new URL(from).host);
  if (/, /.test(location)) return { word: 'FAULT', why: `${here} sent two Location headers; not followed` };
  let to;
  try {
    to = new URL(location, from);
  } catch {
    return { word: 'FAULT', why: `${here} sent a Location that does not parse; not followed` };
  }
  if (to.protocol !== 'https:') return { word: 'FAULT', why: `redirect at ${here} leaves https; not followed` };
  if (to.username || to.password) return { word: 'FAULT', why: `redirect at ${here} carries credentials; not followed` };
  if (site(to.host) !== site(new URL(from).host))
    return { word: 'MOVED', why: `redirect from ${here} to ${plainHost(to.host)}; not followed`, pageOnly: true };
  return { to };
}

async function readCapped(res, cap) {
  const reader = res.body?.getReader();
  if (!reader) return { text: '', cut: false };
  const parts = [];
  let n = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    n += value.length;
    if (n > cap) {
      cut = true;
      // Not awaited: the rest of the body is not wanted, and a cancel that fails changes nothing.
      reader.cancel().catch(() => {});
      break;
    }
  }
  return { text: new TextDecoder().decode(Buffer.concat(parts).subarray(0, cap)), cut };
}

// name: the robots token sites write rules for (letters, hyphens, underscores), not a crawler's.
// userAgent: sent on every request: the name, optionally "/" and a version, optionally one
// parenthesis in plain words, and nothing else, so no contact address fits.
export function createFetcher(options, ...extra) {
  if (extra.length) throw new Error('page-fetcher: createFetcher takes one argument; io is for createFetcherForTests only');
  return build(options, {
    fetch: globalThis.fetch,
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    timeoutMs: TIMEOUT_MS,
  });
}

// For the module's own tests: the network, the clock, the sleep and the time limit, all four given.
export const createFetcherForTests = (options, io) => build(options, io);

function build({ name, userAgent }, { fetch: fetchFn, now, sleep, timeoutMs: timeout }) {
  if (!/^[A-Za-z_-]+$/.test(name)) throw new Error('page-fetcher: the name must be letters, hyphens and underscores');
  if (CRAWLERS.includes(name.toLowerCase()) || /bot$/i.test(name))
    throw new Error(`page-fetcher: ${name} is a crawler's name (${CRAWLERS.join(', ')}, or any ending in "bot"); choose your own`);
  if (userAgent.match(/^[A-Za-z_-]*/)[0].toLowerCase() !== name.toLowerCase())
    throw new Error('page-fetcher: the user agent must start with the name');
  if (!new RegExp(`^${name}(/\\d+(\\.\\d+)*)?( \\([A-Za-z ,;-]+\\))?$`, 'i').test(userAgent))
    throw new Error('page-fetcher: the user agent carries no contact address: name/version (plain words)');
  const failed = (e) =>
    e.name === 'TimeoutError' ? `timed out after ${timeout / 1000} s` : `connection failed (${e.cause?.code ?? e.name})`;

  const robots = new Map(); // origin -> { parsed } or a stop, for this run
  const stopped = new Map(); // site -> { word, why }, for this run
  const lastEnd = new Map(); // site -> when its last request ended
  const gap = new Map(); // site -> wait between its requests: our pace or its crawl delay

  async function request(url, cap) {
    const s = site(new URL(url).host);
    if (lastEnd.has(s)) await sleep(lastEnd.get(s) + (gap.get(s) ?? PACE_MS) - now());
    try {
      const res = await fetchFn(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
        headers: { 'user-agent': userAgent },
      });
      return { res, ...(await readCapped(res, cap)) };
    } finally {
      lastEnd.set(s, now());
    }
  }

  async function readRobots(origin) {
    const host = plainHost(new URL(origin).host);
    const cannot = (word, why) => ({ word, why: `could not read robots.txt at ${host} (${why})` });
    let url = origin + '/robots.txt';
    const seen = new Set();
    for (let hop = 0; ; hop++) {
      seen.add(url);
      let got;
      try {
        got = await request(url, ROBOTS_CAP);
      } catch (e) {
        return cannot('FAULT', failed(e));
      }
      const { res } = got;
      const type = res.headers.get('content-type');
      if (isOurGateway(res.status, type, got.text)) return cannot('FAULT', "our own gateway refused; not the site's answer");
      const location = res.headers.get('location');
      const status = robotsStatus(res.status, !!location);
      if (status === 'redirect') {
        const next = redirectTarget(location, url);
        if (!next.to) return { ...next, why: `could not read robots.txt: ${next.why}` };
        if (seen.has(next.to.href)) return cannot('FAULT', 'redirect loop');
        if (hop === ROBOTS_REDIRECTS) return cannot('FAULT', `redirected more than ${ROBOTS_REDIRECTS} times`);
        url = next.to.href;
        continue;
      }
      if (status === 'none') return { parsed: parseRobots('') };
      if (status !== 'parse') return cannot(status, `HTTP ${res.status}`);
      let text = got.text;
      const marker = robotsBotCheck(text);
      if (marker) return cannot('HOLD', `robots.txt address returned a bot-check page, marker "${marker}"`);
      if (got.cut) {
        // The half last line at the cut is dropped; a cut body with no line break cannot be read.
        const end = text.search(/[\r\n][^\r\n]*$/);
        if (end < 0) return cannot('FAULT', `cut at ${ROBOTS_CAP / 1024} KiB with no line break`);
        text = text.slice(0, end + 1);
      }
      const parsed = parseRobots(text);
      if (!isRobotsFile(text, type, parsed)) return cannot('FAULT', 'robots.txt address did not return a robots file');
      return { parsed };
    }
  }

  async function getOne(asked) {
    let url;
    try {
      url = new URL(asked);
    } catch {
      return { ok: false, word: 'FAULT', why: 'address does not parse; not fetched', url: asked };
    }
    if (url.protocol !== 'https:') return { ok: false, word: 'FAULT', why: 'not https; not fetched', url: asked };
    if (url.username || url.password)
      return { ok: false, word: 'FAULT', why: 'address carries credentials; not fetched', url: asked };
    const first = url.href;
    const seen = new Set();
    const where = () => (url.href === first ? { url: asked } : { url: asked, final: url.href });
    // A stop ends the site for the run, unless it is about this page only.
    const stop = ({ word, why, pageOnly }) => {
      if (!pageOnly) stopped.set(site(url.host), { word, why });
      return { ok: false, word, why, ...where() };
    };

    for (let hop = 0; ; hop++) {
      const host = plainHost(url.host);
      const earlier = stopped.get(site(url.host));
      if (earlier)
        return { ok: false, word: earlier.word, why: `skipped: stopped earlier this run (${earlier.why})`, ...where() };
      seen.add(url.href);

      if (!robots.has(url.origin)) robots.set(url.origin, await readRobots(url.origin));
      const rb = robots.get(url.origin);
      if (!rb.parsed) return stop(rb);
      let verdict;
      try {
        verdict = checkRobots(rb.parsed, name, url.pathname + url.search);
      } catch {
        return stop({ word: 'FAULT', why: `robots.txt at ${host} is too costly to evaluate; cannot confirm access` });
      }
      if (!verdict.allowed) return stop({ word: 'NO', why: `robots.txt at ${host} disallows this page`, pageOnly: true });
      if (verdict.crawlDelay > CRAWL_DELAY_CEILING_S)
        return stop({ word: 'HOLD', why: `robots.txt at ${host} asks a crawl-delay over ${CRAWL_DELAY_CEILING_S} s` });
      // The longest wait any of the site's robots files asked this run: www and the bare host share it.
      gap.set(site(url.host), Math.max(gap.get(site(url.host)) ?? 0, PACE_MS, verdict.crawlDelay * 1000));

      let got;
      try {
        got = await request(url.href, PAGE_CAP);
      } catch (e) {
        return stop({ word: 'FAULT', why: `${failed(e)} at ${host}` });
      }
      const { res } = got;
      const type = res.headers.get('content-type');
      if (isOurGateway(res.status, type, got.text))
        return stop({ word: 'FAULT', why: `our own gateway refused ${host}; not the site's answer` });
      const location = res.headers.get('location');
      const status = pageStatus(res.status, !!location);
      if (status === 'redirect') {
        const next = redirectTarget(location, url.href);
        if (!next.to) return stop(next);
        if (seen.has(next.to.href)) return stop({ word: 'FAULT', why: `redirect loop at ${host}; not followed` });
        if (hop === PAGE_REDIRECTS)
          return stop({ word: 'FAULT', why: `more than ${PAGE_REDIRECTS} redirects at ${host}; not followed` });
        url = next.to;
        continue;
      }
      if (status !== 'ok') return stop({ word: status, why: `${host} answered ${res.status}`, pageOnly: status === 'GONE' });
      // A swallowed rest is tested raw too: an unclosed comment must not hide a bot-check page.
      const { text, rest } = /html/i.test(type) ? htmlText(got.text) : { text: got.text, rest: '' };
      const marker = botCheck(text) ?? botCheck(rest);
      if (marker) return stop({ word: 'HOLD', why: `${host} answered with a bot-check page, marker "${marker}"` });
      return { ok: true, status: res.status, contentType: type, text: got.text, cut: got.cut, ...where() };
    }
  }

  // One request at a time, in the order asked.
  let queue = Promise.resolve();
  function get(url) {
    const p = queue.then(() => getOne(url));
    queue = p.catch(() => {}); // one call that throws does not fail the calls after it
    return p;
  }
  return { get };
}
