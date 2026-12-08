// The page fetcher's decisions: pure functions, no network, no clock.
// Merged from two seats' readers (a price script's robots.mjs and a research reader's robotsrules.js).
// RFC 9309 where it speaks; the offline table (container/page-fetcher-table.test.ts) marks every row that is our choice.

// ---------------------------------------------------------------- robots.txt

// Keys the parser knows, with the misspellings it reads on the safe side. A key is looked up with
// spaces, hyphens and underscores dropped, so "User agent", "User_agent" and "user-agent" are one key.
const KEYS = new Map(
  Object.entries({
    useragent: 'user-agent',
    useragnet: 'user-agent',
    allow: 'allow',
    disallow: 'disallow',
    dissallow: 'disallow',
    dissalow: 'disallow',
    disalow: 'disallow',
    diasllow: 'disallow',
    disallaw: 'disallow',
    crawldelay: 'crawl-delay',
    sitemap: 'sitemap',
  }),
);
const keyOf = (s) => KEYS.get(s.toLowerCase().replace(/[\s_-]+/g, ''));

// RFC 9309 2.2.2: rules and paths are compared in one percent-encoded form. Escaped unreserved
// characters are decoded, other escapes get upper-case hex, raw bytes past ASCII and controls are
// encoded, and so is each character some URL class encodes in a path or a query: space " ' < > ^ `
// { } |. One set for path and query, since a wildcard rule can reach from one into the other;
// rule and path both pass through here, so it need not follow any one Node version.
const UNRESERVED = /[A-Za-z0-9\-._~]/;
const ENC = new Set(' "\'<>^`{}|');
const hex2 = (b) => '%' + b.toString(16).toUpperCase().padStart(2, '0');
export function normPath(s) {
  const bytes = Buffer.from(s, 'utf8');
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    const pair = String.fromCharCode(bytes[i + 1], bytes[i + 2]);
    if (b === 0x25 && /^[0-9A-Fa-f]{2}$/.test(pair)) {
      const ch = String.fromCharCode(parseInt(pair, 16));
      out += UNRESERVED.test(ch) ? ch : '%' + pair.toUpperCase();
      i += 2;
    } else if (b >= 0x80 || b < 0x20 || b === 0x7f) {
      out += hex2(b);
    } else {
      const c = String.fromCharCode(b);
      out += ENC.has(c) ? hex2(b) : c;
    }
  }
  return out;
}

// One pass over the lines. A group is a run of User-agent lines and the rules after it; only an
// Allow or Disallow line ends the run (Crawl-delay, Sitemap and unknown lines do not). Keys are
// cut by index, never by a pattern over the whole line. `taken` counts the lines read as a key.
export function parseRobots(text) {
  const groups = [];
  let cur = null;
  let inRun = false;
  let taken = 0;
  for (let line of text.split(/\r\n|\r|\n/)) {
    const hash = line.indexOf('#');
    if (hash >= 0) line = line.slice(0, hash);
    line = line.trim();
    let key;
    let val;
    let counts = true;
    const colon = line.indexOf(':');
    if (colon > 0 && (key = keyOf(line.slice(0, colon).trim()))) val = line.slice(colon + 1);
    else {
      // No colon: the key is the first word, else the first two words ("User agent *").
      const sp = line.search(/\s/);
      if (sp > 0) {
        if ((key = keyOf(line.slice(0, sp)))) val = line.slice(sp);
        else {
          const rest = line.slice(sp).trimStart();
          const end = rest.search(/\s/) < 0 ? rest.length : rest.search(/\s/);
          if ((key = keyOf(line.slice(0, sp) + rest.slice(0, end)))) val = rest.slice(end);
        }
      }
      // A no-colon line still parses (an agent line opens its group), but it shows the body is a
      // robots file only with a star value ("User agent *") or, inside a group, a path ("Disallow /x"):
      // "User agent not supported" then "Allow cookies to continue" are sentences.
      counts = /^\s*\*/.test(val) || (!!cur && /^\s*\//.test(val));
    }
    if (!key) continue;
    if (counts) taken++;
    if (key === 'sitemap') continue;
    val = val.trim();
    if (key === 'user-agent') {
      if (!inRun) groups.push((cur = { agents: [], rules: [], delay: null }));
      // A star followed by words is the star; any other value keeps its leading letters, hyphens and underscores.
      cur.agents.push(val === '*' || /^\*\s/.test(val) ? '*' : (val.match(/^[A-Za-z_-]*/)[0].toLowerCase()));
      inRun = true;
    } else if (key === 'crawl-delay') {
      if (cur && /^\d+(\.\d+)?$/.test(val)) cur.delay = Number(val);
    } else {
      inRun = false;
      if (cur && val) cur.rules.push({ allow: key === 'allow', pat: normPath(val) });
    }
  }
  return { groups, taken };
}

// A 200 at the robots address that is a web page (an html type) or text with no line the parser
// took is not a robots file. An empty or comments-only file is one: it has no rules.
export function isRobotsFile(text, contentType, parsed = parseRobots(text)) {
  if (/html/i.test(contentType)) return false;
  const hasText = text.split(/\r\n|\r|\n/).some((l) => {
    const h = l.indexOf('#');
    return (h < 0 ? l : l.slice(0, h)).trim() !== '';
  });
  return !hasText || parsed.taken > 0;
}

// Wildcard match with two pointers and the last star, no regular expression. A rule matches a
// prefix of the path; a trailing $ pins the end. Every step counts against one budget per check,
// so a costly file stops the check (it throws) and never passes it.
const MAX_STEPS = 20e6;
function matches(rule, path, budget) {
  const anchored = rule.endsWith('$');
  const pat = anchored ? rule.slice(0, -1) : rule;
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < path.length || (i < pat.length && pat[i] === '*')) {
    if (++budget.steps > MAX_STEPS) throw new Error('budget');
    if (i === pat.length && !anchored) return true;
    if (pat[i] === '*') {
      star = i++;
      mark = j;
    } else if (j < path.length && pat[i] === path[j]) {
      i++;
      j++;
    } else if (star >= 0) {
      i = star + 1;
      j = ++mark;
    } else return false;
  }
  return i === pat.length;
}

// The robots check: robots text (or what parseRobots made of it), our name and a path in; allowed,
// the rule that decided, and the crawl delay of the group selected for our name out. The group for
// our name wins over the star group; the longest matching rule wins; Allow wins a tie. An empty
// path is the root. Throws 'budget' when the rules are too costly to evaluate.
// The operator's rule, past the standard: a Disallow written for ClaudeBot, anthropic-ai or Claude-User
// binds every name, whatever our own group allows. Their Allow lines and crawl delay bind no one else.
const BARRED = ['claudebot', 'anthropic-ai', 'claude-user'];
// Names no fetcher may take (createFetcher also refuses any name ending in "bot"): the barred ones and
// Anthropic's search crawler. A list of its own, so a name added here does not widen the veto.
export const CRAWLERS = [...BARRED, 'claude-searchbot'];
export function checkRobots(robots, name, path) {
  const { groups } = typeof robots === 'string' ? parseRobots(robots) : robots;
  const me = name.toLowerCase();
  let use = groups.filter((g) => g.agents.includes(me));
  if (!use.length) use = groups.filter((g) => g.agents.includes('*'));
  const p = normPath(path || '/');
  const budget = { steps: 0 };
  let best = null;
  let crawlDelay = null;
  for (const g of use) {
    if (g.delay !== null) crawlDelay = Math.max(crawlDelay ?? 0, g.delay);
    for (const r of g.rules)
      if (
        (!best || r.pat.length > best.pat.length || (r.pat.length === best.pat.length && r.allow)) &&
        matches(r.pat, p, budget)
      )
        best = r;
  }
  const veto = groups
    .filter((g) => g.agents.some((a) => BARRED.includes(a)))
    .flatMap((g) => g.rules)
    .find((r) => !r.allow && matches(r.pat, p, budget));
  return { allowed: !veto && (!best || best.allow), rule: veto ?? best, crawlDelay };
}

// ---------------------------------------------------------------- answers

// Stop words, one per stop: NO the site said no; HOLD looks like a no; LATER try another day;
// GONE nothing there; FAULT our own trouble, no verdict; MOVED a redirect to another site, no verdict.

// Robots file status: 'parse' | 'none' (no file, fetch) | 'redirect' | a stop word.
// A 3xx with no Location is FAULT here (no robots file to read) and HOLD on a page.
export const robotsStatus = (s, hasLocation) =>
  s === 200
    ? 'parse'
    : s === 404 || s === 410
      ? 'none'
      : s >= 300 && s < 400 && hasLocation
        ? 'redirect'
        : s === 401 || s === 403
        ? 'HOLD'
        : s === 451
          ? 'NO'
          : s === 408 || s === 429 || (s >= 500 && s < 600)
            ? 'LATER'
            : 'FAULT';

// Page status: 'ok' | 'redirect' | a stop word. A 3xx with no Location is HOLD (blocks answer so).
export const pageStatus = (s, hasLocation) =>
  s === 200 || s === 203
    ? 'ok'
    : s === 204 || s === 205
      ? 'GONE'
      : s === 202 || s === 206
        ? 'LATER'
        : s >= 200 && s < 300
          ? 'FAULT'
          : s >= 300 && s < 400
            ? hasLocation
              ? 'redirect'
              : 'HOLD'
            : [401, 403, 406, 451, 999].includes(s)
              ? 'NO'
              : s === 404 || s === 410
                ? 'GONE'
                : s === 408 || s === 429 || (s >= 500 && s < 600)
                  ? 'LATER'
                  : 'FAULT';

// Our own gateway's refusal: 401 or 403, a json type, and a JSON object holding one of the
// gateway's own keys or its app_not_connected error. An error or message field alone is the site's.
// With no sample to go on, a gateway 5xx, a plain-text refusal and a 2.20.0 rate limit (a 429) read as the site's.
const GATEWAY_KEYS = ['rule_name', 'dashboard_url', 'connect_url'];
export function isOurGateway(status, contentType, body) {
  if ((status !== 401 && status !== 403) || !/json/i.test(contentType)) return false;
  let o;
  try {
    o = JSON.parse(body);
  } catch {
    return false;
  }
  return (
    o !== null && typeof o === 'object' && (GATEWAY_KEYS.some((k) => k in o) || o.error === 'app_not_connected')
  );
}

// Html to visible text in one walk. Script and style blocks, comments and tags drop; a "<" not
// followed by a letter, "/", "!" or "?" is text. A tag or block that never closes swallows the
// rest, and `rest` holds it raw ('' when nothing was swallowed). Entities decode in one pass.
export function htmlText(raw) {
  const out = [];
  let i = 0;
  let rest = '';
  while (i < raw.length) {
    const lt = raw.indexOf('<', i);
    if (lt < 0) {
      out.push(raw.slice(i));
      break;
    }
    out.push(raw.slice(i, lt));
    if (!/[A-Za-z/!?]/.test(raw[lt + 1] || '')) {
      out.push('<');
      i = lt + 1;
      continue;
    }
    if (raw.startsWith('<!--', lt)) {
      const ce = raw.indexOf('-->', lt + 4);
      if (ce < 0) {
        rest = raw.slice(lt);
        break;
      }
      out.push(' ');
      i = ce + 3;
      continue;
    }
    const name = (/^<([A-Za-z]+)/.exec(raw.slice(lt, lt + 12)) || [])[1]?.toLowerCase();
    let gt = raw.indexOf('>', lt + 1);
    if (gt < 0) {
      rest = raw.slice(lt);
      break;
    }
    if (name === 'script' || name === 'style') {
      let p = gt;
      let end = -1;
      while ((p = raw.indexOf('</', p + 1)) >= 0)
        if (raw.slice(p + 2, p + 2 + name.length).toLowerCase() === name) {
          end = p;
          break;
        }
      if (end < 0 || (gt = raw.indexOf('>', end)) < 0) {
        rest = raw.slice(lt);
        break;
      }
    }
    out.push(' ');
    i = gt + 1;
  }
  const text = out
    .join('')
    .replace(/&(nbsp|amp|lt|gt|quot|#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6}));/g, (m, e, dec, hex) => {
      if (dec === undefined && hex === undefined) return { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"' }[e];
      const cp = dec !== undefined ? Number(dec) : parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
    })
    .replace(/\s+/g, ' ');
  return { text, rest };
}

// The bot-check test: a crude keyword guess on visible text. It can only stop (HOLD), never pass
// anything. It names our marker, not the site's words. Both limits are our choice: it reads the first
// 5,000 characters, and a page of 20,000 or more is not tested, because a false HOLD on a long
// reference page costs more than a wall it misses, which the seat's own reading of the page catches.
const MARKERS = [
  ['captcha', /\bcaptcha\b/i],
  ['robot check', /robot check/i],
  ['are you a robot', /are you a robot/i],
  ['are you a human', /are you a human/i],
  ['verify you are human', /verify you are (a )?human/i],
  ['access denied', /access denied/i],
  ['unusual traffic', /unusual traffic/i],
  ['just a moment', /just a moment/i],
  ['cf-chl', /cf-chl/i],
];
export function botCheck(text) {
  if (text.length >= 20000) return null;
  const head = text.slice(0, 5000);
  return MARKERS.find(([, re]) => re.test(head))?.[0] ?? null;
}
// A robots body that opens with a tag and trips the test is a bot-check page, not a robots file.
export const robotsBotCheck = (body) =>
  body.trimStart().startsWith('<') ? botCheck(htmlText(body.slice(0, 5000)).text) : null;

// A site-written host in a message: lower-case letters, digits, dots, hyphens and a port colon only,
// anything else as "?", and a long one cut to its right end (the part that names the site).
export function plainHost(h) {
  const s = String(h).toLowerCase().replace(/[^a-z0-9.:-]/g, '?');
  return s.length > 60 ? '...' + s.slice(-57) : s;
}
