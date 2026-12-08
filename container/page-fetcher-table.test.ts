import { describe, expect, it } from 'vitest';

import {
  botCheck,
  checkRobots,
  htmlText,
  isOurGateway,
  isRobotsFile,
  pageStatus,
  parseRobots,
  plainHost,
  robotsBotCheck,
  robotsStatus,
} from './skills/page-fetcher/rules.mjs';

// The page fetcher's offline table: the robots check and the answer rules, no network.
// Merged from two seats' tables. Each label keeps its source: "G" the price script's
// price-robots-test.mjs (ptN Fathom's v2 read, v31-N/v32/v33-N its later reads), "S" the research
// reader's robotstable.js (its row numbers). Rows are in two parts: the rules RFC 9309 decides,
// and our choices. "Settled:" marks a row where the seeds disagreed, with the side taken.

type Row = [label: string, robots: string, path: string, allowed: boolean, name?: string];
const G = 'steward-price-check';
const S = 'scoutreader';
const allowed = (text: string, path: string, name = S) => checkRobots(text, name, path).allowed;
const quick = (f: () => unknown) => {
  const t = Date.now();
  f();
  return Date.now() - t;
};

const standard: Row[] = [
  ['G grouped agents', 'User-agent: *\nUser-agent: other\nDisallow: /x\n', '/x/1', false, G],
  ['G wildcard allow vs Disallow /', 'User-agent: *\nDisallow: /\nAllow: /*.css$\n', '/p/item', false, G],
  ['G wildcard allow still allows its own match', 'User-agent: *\nDisallow: /\nAllow: /*.css$\n', '/a/b.css', true, G],
  ['G $ anchors', 'User-agent: *\nDisallow: /*.css$\n', '/a.css?x', true, G],
  ['G trailing comment stripped', 'User-agent: * # all\nDisallow: /cart # no carts\n', '/cart/1', false, G],
  ['G allow shorter than disallow loses', 'User-agent: *\nAllow: /a\nDisallow: /ab\n', '/abc', false, G],
  ['G tie goes to allow', 'User-agent: *\nAllow: /ab\nDisallow: /ab\n', '/ab', true, G],
  ['G our own group beats *', 'User-agent: *\nDisallow: /\n\nUser-agent: steward-price-check\nAllow: /\n', '/p', true, G],
  ['G empty Disallow allows', 'User-agent: *\nDisallow:\n', '/p', true, G],
  ['G no file means no rules', '', '/p', true, G],
  ['G pt1 sitemap does not end the agent run', 'User-agent: *\nSitemap: https://x/s.xml\nUser-agent: otherbot\nDisallow: /private\n', '/private', false, G],
  ['G pt1 empty Disallow ends the run', 'User-agent: *\nDisallow:\nUser-agent: otherbot\nDisallow: /private\n', '/private', true, G],
  ['G pt3 versioned agent line matches us', 'User-agent: *\nAllow: /\n\nUser-agent: steward-price-check/1.0\nDisallow: /\n', '/p', false, G],
  ['G pt3 agent match ignores case', 'User-agent: Steward-Price-Check\nDisallow: /\n', '/p', false, G],
  ['G pt3 star still read raw', 'User-agent: *\nDisallow: /x\n', '/x', false, G],
  ['G pt3 other agent with our prefix does not match', 'User-agent: steward-price-checker\nDisallow: /\n', '/p', true, G],
  ['G pt4 raw non-ASCII rule vs encoded path', 'User-agent: *\nDisallow: /café/\n', new URL('https://h/café/1').pathname, false, G],
  ['G pt4 escaped letter in path', 'User-agent: *\nDisallow: /cart\n', '/%63art', false, G],
  ['G pt4 raw non-ASCII Disallow beats shorter escaped Allow', 'User-agent: *\nAllow: /caf%C3\nDisallow: /café\n', '/caf%C3%A9', false, G],
  ['G pt5 CR-only line endings', 'User-agent: *\rDisallow: /x\r', '/x', false, G],
  ['G CRLF line endings', 'User-agent: *\r\nDisallow: /x\r\n', '/x', false, G],
  ['G v31-3 key named constructor is ignored', 'User-agent: steward-price-check\nconstructor: x\nUser-agent: other\nDisallow: /\n', '/p', false, G],
  ['G v33-1 tab before the colon on Disallow', 'User-agent: *\nDisallow\t: /p/\n', '/p/1', false, G],
  ['G v33-1 tab before the colon on User-agent', 'User-agent\t: *\nDisallow: /p/\n', '/p/1', false, G],
  ['S 2 escaped unreserved in URL: /%7Efoo vs rule /~foo', 'User-agent: *\nDisallow: /~foo', '/%7Efoo', false],
  ['S 2 escaped unreserved in rule: /%7Efoo vs path /~foo', 'User-agent: *\nDisallow: /%7Efoo', '/~foo', false],
  ['S 2 raw non-ASCII rule vs encoded path', 'User-agent: *\nDisallow: /foo/ツ', '/foo/%E3%83%84', false],
  ['S 2 longest wins', 'User-agent: *\nDisallow: /a\nAllow: /a/b', '/a/b', true],
  ['S 2 allow wins tie', 'User-agent: *\nDisallow: /a\nAllow: /a', '/a', true],
  ['S 2 length measured after normalizing', 'User-agent: *\nDisallow: /a\nAllow: /%61%62', '/ab', true],
  ['S 5 Sitemap inside UA run: ours first, other last', 'User-agent: scoutreader\nSitemap: http://a/s.xml\nUser-agent: other\nDisallow: /x', '/x', false],
  ['S 5 Allow line ends the run', 'User-agent: scoutreader\nAllow: /\nUser-agent: *\nDisallow: /x', '/x', true],
  ['S 6 substring no longer matches', 'User-agent: scout\nDisallow: /\nUser-agent: *\nAllow: /', '/x', true],
  ['S 6 slash version matches', 'User-agent: ScoutReader/1.0\nDisallow: /x', '/x', false],
  ['S 6 case ignored', 'User-agent: SCOUTREADER\nDisallow: /x', '/x', false],
  ['S 6 star kept whole', 'User-agent: *\nDisallow: /x', '/x', false],
  ['S 6 specific beats star', 'User-agent: scoutreader\nAllow: /\nUser-agent: *\nDisallow: /', '/x', true],
  ['S 7 bare CR lines', 'User-agent: *\rDisallow: /x\rAllow: /y', '/x', false],
  ['S 7 CRLF', 'User-agent: *\r\nDisallow: /x\r\n', '/x', false],
  ['S 9 empty Disallow allows', 'User-agent: *\nDisallow:', '/x', true],
  ['S 9 wildcard and end anchor', 'User-agent: *\nDisallow: /*.php$', '/a/b.php', false],
  ['S 9 anchor does not match query', 'User-agent: *\nDisallow: /*.php$', '/a.php?x=1', true],
  ['S 9 no star group, no rules', 'User-agent: other\nDisallow: /', '/x', true],
  ['S 9 allow on a folder, longer disallow inside it', 'User-agent: *\nAllow: /a/\nDisallow: /a/b/', '/a/b/c', false],
  ['S 9 allow on a folder, other file inside it', 'User-agent: *\nAllow: /a/\nDisallow: /a/b/', '/a/c', true],
  ['S 13 star matches in the middle', 'User-agent: *\nDisallow: /a*c/d', '/abbc/d/e', false],
  ['S 13 star may match nothing', 'User-agent: *\nDisallow: /a*b', '/ab', false],
  ['S 13 constructor key is no rule', 'User-agent: *\nconstructor: /private', '/private', true],
  ['new: a comment holding a line separator is all comment', 'User-agent: *\n# note Disallow: /x\n', '/x', true],
  ['new: a rule before any User-agent line belongs to no group', 'Disallow: /x\nUser-agent: *\nAllow: /', '/x', true],
];

const choices: Row[] = [
  ['G pt1 crawl-delay does not end the agent run', 'User-agent: *\nCrawl-delay: 10\nUser-agent: otherbot\nDisallow: /private\n', '/private', false, G],
  ['G pt4 lower-case hex rule vs upper-case path', 'User-agent: *\nDisallow: /caf%c3%a9/\n', '/caf%C3%A9/1', false, G],
  ['G pt4 escaped star in rule stays literal', 'User-agent: *\nDisallow: /a%2Ab\n', '/aXb', true, G],
  ['G pt4 bad escape does not throw', 'User-agent: *\nDisallow: /a%zz\n', '/a%zz/1', false, G],
  ['G pt7 missing colon', 'User-agent: *\nDisallow /x\n', '/x', false, G],
  ['G no-colon value with a colon', 'User-agent: *\nDisallow /a:b\n', '/a:b/1', false, G],
  ['G pt7 misspelled disallow', 'User-agent: *\nDissallow: /x\n', '/x', false, G],
  ['G v31-8 raw space in a rule matches the encoded path', 'User-agent: *\nDisallow: /a b\n', new URL('https://h/a b/1').pathname, false, G],
  ['G v31-8 raw brace in a rule', 'User-agent: *\nDisallow: /{x}\n', new URL('https://h/{x}').pathname, false, G],
  ['G v31-12 "User agent" with a space', 'User agent: *\nDisallow: /x\n', '/x', false, G],
  ['G v31-12 "User_agent"', 'User_agent: *\nDisallow: /x\n', '/x', false, G],
  ['G v31-12 "* (all robots)" is the star group', 'User-agent: * (all robots)\nDisallow: /x\n', '/x', false, G],
  ['G BOM at the start', '﻿User-agent: *\nDisallow: /x\n', '/x', false, G],
  ['G v33-1 no-break space before the colon on Disallow', 'User-agent: *\nDisallow : /p/\n', '/p/1', false, G],
  ['G v33-1 no-break space before the colon on User-agent', 'User-agent : *\nDisallow: /p/\n', '/p/1', false, G],
  ['S 2 hex case: rule %e3 vs path %E3', 'User-agent: *\nDisallow: /a%e3%83%84', '/a%E3%83%84', false],
  ['S 2 escaped star stays literal', 'User-agent: *\nDisallow: /a%2Ab', '/aXXb', true],
  ['S 2 escaped star matches itself', 'User-agent: *\nDisallow: /a%2Ab', '/a%2Ab', false],
  ['S 2 escaped dollar stays literal', 'User-agent: *\nDisallow: /a%24', '/a', true],
  ['S 2 malformed escape no throw', 'User-agent: *\nDisallow: /a%zz', '/a%zz', false],
  ['S 4 misspelling Dissallow', 'User-agent: *\nDissallow: /x', '/x', false],
  ['S 4 missing colon', 'User-agent *\nDisallow /x', '/x', false],
  ['S 5 Crawl-delay inside UA run: ours first, other last', 'User-agent: ScoutReader\nCrawl-delay: 5\nUser-agent: other\nDisallow: /x', '/x', false],
  ['S 5 unknown key inside UA run: ours first, other last', 'User-agent: scoutreader\nFoo: bar\nUser-agent: other\nDisallow: /x', '/x', false],
  ['S 6 empty value matches nothing', 'User-agent:\nDisallow: /\nUser-agent: *\nAllow: /', '/x', true],
  ['S 8 BOM at top ignored', '﻿User-agent: *\nDisallow: /x', '/x', false],
  ['S 16a star then words is the star', 'User-agent: * (all robots)\nDisallow: /x', '/x', false],
  ['S 16a star then one word', 'User-agent: * all\nDisallow: /x', '/x', false],
  // Settled: the price script read any value led by a star as the star; the research reader, as Google does, reads only a star alone or followed by a space.
  ['S 16a star-led name is not a star', 'User-agent: *bot\nDisallow: /x', '/x', true],
  ['S 16b rule with raw space vs encoded path', 'User-agent: *\nDisallow: /my files/', '/my%20files/a.pdf', false],
  ['S 16d "User agent *" with no colon', 'User agent *\nDisallow: /x', '/x', false],
  ['Fathom 2 control: a no-colon agent line inside a run joins it', 'User-agent: other\nUser-agent scoutreader\nDisallow: /x', '/x', false],
  ['Fathom 2b a no-colon agent line first still opens its group', 'User-agent scoutreader\nDisallow: /x\nUser-agent: *\nAllow: /', '/x', false],
  ['Fathom 2b a no-colon ClaudeBot line first still bars every name', 'User-agent ClaudeBot\nDisallow: /x\nUser-agent: *\nAllow: /', '/x', false],
  ['Fathom 2b control: the same file with colons', 'User-agent: scoutreader\nDisallow: /x\nUser-agent: *\nAllow: /', '/x', false],
  ['Fathom 2b control: the ClaudeBot file with colons', 'User-agent: ClaudeBot\nDisallow: /x\nUser-agent: *\nAllow: /', '/x', false],
  ['S 16d "User agent" with colon', 'User agent: *\nDisallow: /x', '/x', false],
  ['S 16e twenty spaces before the colon', 'User-agent: *\nDisallow' + ' '.repeat(20) + ': /x', '/x', false],
  ['S 16e thirty spaces before the colon, agent line', 'User-agent' + ' '.repeat(30) + ': *\nDisallow: /x', '/x', false],
  ['S 13 key past 24 chars is no key', 'User-agent: *\n' + 'a'.repeat(30) + ': x\nDisallow: /y', '/y', false],
  ['S 13 colon later in a no-colon line', 'User-agent: *\nDisallow /a:b', '/a:b', false],
  // Settled: the research reader refused a rule over 2048 characters; the step budget below is now the one limit.
  ['S 13 a rule over 2048 chars is read like any other', 'User-agent: *\nDisallow: /' + 'a'.repeat(2100), '/' + 'a'.repeat(2100), false],
  // A rule is matched as written. RFC 9309 starts every pattern with "/" (2.2, the ABNF) and matches
  // from the first octet of the path (2.2.2), and is silent on a line that breaks the grammar.
  // Google's parser (google/robotstxt at 22b355ff, read, not run) prepends no slash and anchors at
  // the start of the path. So a slash-less rule matches nothing, unless a star lets it.
  ['new: a slash-less Disallow matches nothing', 'User-agent: *\nDisallow: private\n', '/private', true, G],
  ['new: a slash-less Disallow led by a star matches through it', 'User-agent: *\nDisallow: *private\n', '/private', false, G],
  ['new: an empty path is the root', 'User-agent: *\nDisallow: /\n', '', false],
];

describe('robots table: rules of the standard (RFC 9309)', () => {
  it.each(standard)('%s', (_label, text, path, want, name) => {
    expect(allowed(text, path, name)).toBe(want);
  });
});

describe('robots table: our choices', () => {
  it.each(choices)('%s', (_label, text, path, want, name) => {
    expect(allowed(text, path, name)).toBe(want);
  });

  it('S 16b rule with quote, braces, angle brackets, backtick matches the URL-encoded path', () => {
    for (const c of ['"', '{', '}', '<', '>', '`'])
      expect(allowed('User-agent: *\nDisallow: /a' + c + 'b', new URL('http://h/a' + c + 'b').pathname)).toBe(false);
  });

  it('S 16b apostrophe in the query part of a rule', () => {
    const u = new URL("http://h/s?q=a'b");
    expect(allowed("User-agent: *\nDisallow: /s?q=a'b", u.pathname + u.search)).toBe(false);
  });

  it('S 16b apostrophe in a path is not encoded by the URL class', () => {
    expect(allowed("User-agent: *\nDisallow: /it's", new URL("http://h/it's").pathname)).toBe(false);
  });

  // Settled: the price script encoded controls and space " < > ` { } everywhere; the research
  // reader split path and query as the URL class does. Now one set for both, every character the
  // URL class encodes in either part (Fathom 3: a wildcard rule reaches from the path into the query).
  it('new: every ASCII character in a rule matches the path the URL class sends', () => {
    for (let c = 1; c < 0x80; c++) {
      const ch = String.fromCharCode(c);
      // Line ends end the rule, the URL class drops tabs, and # ? % \ $ * mean something else in a rule.
      if ('\t\n\r#?%\\$*'.includes(ch)) continue;
      const u = new URL(`https://h/a${ch}b?q${ch}r`);
      expect(allowed(`User-agent: *\nDisallow: /a${ch}b?q${ch}r`, u.pathname + u.search), ch).toBe(false);
    }
  });

  // Regression (CI on Node 24, PR 61): the URL class there encodes "^" in a path, as the WHATWG
  // path percent-encode set says; Node 22 leaves it raw. normPath encodes it, so both sides agree on
  // either. "|" no URL class encodes, but a link may arrive with it encoded.
  it('a raw caret or bar in a rule matches the path with it encoded', () => {
    expect(allowed('User-agent: *\nDisallow: /a^b', '/a%5Eb')).toBe(false);
    expect(allowed('User-agent: *\nDisallow: /a|b', '/a%7Cb')).toBe(false);
  });

  // Paths raw, so the Node version does not decide the row.
  it('Fathom 3 a wildcard rule reaches into the query in the same encoding', () => {
    expect(allowed('User-agent: *\nDisallow: /*^', '/p?x=^')).toBe(false);
    expect(allowed("User-agent: *\nDisallow: /*'", "/p?x='")).toBe(false);
  });

  it('Fathom 3 control: a rule with its own query matches', () => {
    expect(allowed('User-agent: *\nDisallow: /*?x=^', '/p?x=^')).toBe(false);
  });

  it('G and S every misspelling of a key the seeds read is read', () => {
    for (const key of ['Dissallow', 'Dissalow', 'Disalow', 'Diasllow', 'Disallaw'])
      expect(allowed(`User-agent: *\n${key}: /x`, '/x'), key).toBe(false);
    expect(allowed('User-agnet: scoutreader\nDisallow: /x', '/x')).toBe(false);
  });

  // The operator's rule: a robots file that bars ClaudeBot, anthropic-ai or Claude-User is a no for every seat.
  it('Fathom 1 a Disallow for ClaudeBot, anthropic-ai or Claude-User binds every name, over the star group', () => {
    for (const bot of ['ClaudeBot', 'anthropic-ai', 'Claude-User'])
      expect(allowed(`User-agent: ${bot}\nDisallow: /\n\nUser-agent: *\nAllow: /`, '/x'), bot).toBe(false);
  });

  it('Fathom 1 control: the name claudebot is barred by its own group', () => {
    expect(allowed('User-agent: ClaudeBot\nDisallow: /\n\nUser-agent: *\nAllow: /', '/x', 'claudebot')).toBe(false);
  });

  it('a Disallow for Claude-SearchBot binds only its own group: the start list is not the veto', () => {
    expect(allowed('User-agent: Claude-SearchBot\nDisallow: /\n\nUser-agent: *\nAllow: /', '/x')).toBe(true);
  });

  it("Fathom 1 an Allow for ClaudeBot binds no one else", () => {
    expect(allowed('User-agent: ClaudeBot\nAllow: /\n\nUser-agent: *\nDisallow:', '/x')).toBe(true);
  });

  it('S 13 a parsed file works in the check', () => {
    expect(checkRobots(parseRobots('User-agent: *\nDisallow: /x'), S, '/x').allowed).toBe(false);
  });
});

describe('robots table: crawl delay (our choice, decision 7)', () => {
  it('S 10 crawl-delay parsed as a number, allowed checked beside it', () => {
    expect(checkRobots('User-agent: *\nCrawl-delay: 7\nDisallow: /z', S, '/x')).toMatchObject({ crawlDelay: 7, allowed: true });
  });

  it('new: a crawl-delay before any User-agent line belongs to no group', () => {
    expect(checkRobots('Crawl-delay: 50\nUser-agent: *\nDisallow:', S, '/x').crawlDelay).toBeNull();
  });

  it('new: two groups for our name: the longer delay', () => {
    expect(checkRobots('User-agent: scoutreader\nCrawl-delay: 9\nDisallow: /a\n\nUser-agent: scoutreader\nCrawl-delay: 5\nDisallow: /b', S, '/x').crawlDelay).toBe(9);
  });

  it('S 10 crawl-delay garbage ignored, allowed too', () => {
    expect(checkRobots('User-agent: *\nCrawl-delay: soon', S, '/x')).toMatchObject({ crawlDelay: null, allowed: true });
  });

  // Settled: the research reader waited 30 s for a longer delay; decision 7 stops the site with HOLD
  // instead (the fetch test "crawl-delay over 30 s stops HOLD"). The check reads the number whole.
  it('S 10 crawl-delay over the ceiling is read whole', () => {
    expect(checkRobots('User-agent: *\nCrawl-delay: 45', S, '/x').crawlDelay).toBe(45);
  });
});

// Settled: the price script failed any of its rows over 200 ms; the research reader gave its slow
// rows 1 s. Both bounds catch a stall (seconds); 1 s is kept so a loaded CI runner does not fail a
// row that is linear, and only the slow-input rows carry a bound.
describe('robots table: slow input finishes or throws, never passes', () => {
  it('G pt17 many stars must match, fast', () => {
    let got: boolean | undefined;
    expect(quick(() => (got = allowed('User-agent: *\nDisallow: /*a*a*a*a*a*b\n', '/' + 'a'.repeat(5000) + 'b', G)))).toBeLessThan(1000);
    expect(got).toBe(false);
  });

  it('G pt17 many stars: no backtracking blow-up', () => {
    let got: boolean | undefined;
    expect(quick(() => (got = allowed('User-agent: *\nDisallow: /*a*a*a*a*a*b\n', '/' + 'a'.repeat(5000), G)))).toBeLessThan(1000);
    expect(got).toBe(true);
  });

  it('S 13 six stars on a 160-char path is fast', () => {
    expect(quick(() => allowed('User-agent: *\nDisallow: /*a*a*a*a*a*b', '/' + 'a'.repeat(160)))).toBeLessThan(1000);
  });

  it('S 13 budget runs out: throws, never no-match', () => {
    const text = 'User-agent: *\n' + ('Disallow: /*' + 'a'.repeat(1500) + 'b\n').repeat(8);
    expect(() => checkRobots(text, S, '/' + 'a'.repeat(4000))).toThrow('budget');
  });

  for (const [label, line] of [
    ['G v32-1 long letter-spaces-letter line, no colon', 'a' + ' '.repeat(500 * 1024) + 'b'],
    ['G v32-1 same with a colon at the end', 'a' + ' '.repeat(500 * 1024) + 'b:'],
    ['G v33-3 letter-spaces-letter line with U+2028', 'a' + ' '.repeat(500 * 1024) + 'b c'],
  ])
    it(`${label}: no regex stall`, () => {
      let got: boolean | undefined;
      expect(quick(() => (got = allowed('User-agent: *\nDisallow: /x\n' + line + '\n', '/x', G)))).toBeLessThan(1000);
      expect(got).toBe(false);
    });

  it('S 13 one long line of spaces parses fast', () => {
    expect(quick(() => allowed('a' + ' '.repeat(512 * 1024) + 'a', '/x'))).toBeLessThan(1000);
  });

  it('S 13 blank lines after a tag is fast', () => {
    expect(quick(() => isRobotsFile('<' + '\n'.repeat(512 * 1024), 'text/plain'))).toBeLessThan(1000);
  });

  it('S 14 unclosed tags are fast', () => {
    expect(quick(() => htmlText('<a '.repeat(1.5e6)))).toBeLessThan(2000);
  });
});

describe('answers: is it a robots file (our choice)', () => {
  it.each([
    ['S 12 html content type is a web page', 'User-agent: *\nDisallow: /x', 'text/html; charset=utf-8', false],
    ['S 12 tag-led text with no robots line is a web page', '<!doctype html><p>Welcome</p>', 'text/plain', false],
    ['S 12 plain robots file is not a web page', 'User-agent: *\nDisallow: /x', 'text/plain', true],
    ['S 12 empty body is no rules, not a web page', '', 'text/plain', true],
    ['S 12 BOM then robots lines', '﻿User-agent: *\nDisallow: /x', null, true],
    ['S 13 rule line far down still counts', '<!-- x -->\nUser-agent: *\nDisallow: /x', 'text/plain', true],
    ['S 16c plain-text refusal is no robots file', 'Access denied', 'text/plain', false],
    ['S 16c json refusal is no robots file', '{"error":"forbidden"}', 'application/json', false],
    ['S 16c sitemap-only file is a robots file', 'Sitemap: https://h/s.xml', 'text/plain', true],
    ['S 16c comment-only file is a robots file with no rules', '# nothing here\n\n', 'text/plain', true],
    ['S 16c a real file is a robots file', 'User-agent: *\nDisallow:', 'text/plain', true],
    ['new: a comment and one non-rule line is not a robots file', '# rules\nhello', 'text/plain', false],
    ['Fathom 2 a sentence led by Allow is no robots file', 'Allow cookies to continue', 'text/plain', false],
    ['Fathom 2 a sentence led by User agent is no robots file', 'User agent not supported', 'text/plain', false],
    ['Fathom 2b only no-colon rule lines, no group: no robots file', 'Disallow /x\nAllow /y', 'text/plain', false],
    ['Fathom 2b no colons at all: the agent line opens a group and its rule counts', 'User-agent scoutreader\nDisallow /x', 'text/plain', true],
    ['Fathom 2b a lone no-colon star agent line counts', 'User agent *', 'text/plain', true],
    ['Fathom 2c a sentence group then an Allow sentence: no robots file', 'User agent not supported\nAllow cookies to continue', 'text/plain', false],
    ['Fathom 2c a sentence group then a Crawl delay sentence: no robots file', 'User agent not supported\nCrawl delay is too long', 'text/plain', false],
    ['Fathom 2c a sentence group then a Sitemap sentence: no robots file', 'User agent not supported\nSitemap not found', 'text/plain', false],
    ['Fathom 2c a sentence group then a User agent sentence: no robots file', 'User agent not supported\nUser agent unknown', 'text/plain', false],
  ] as const)('%s', (_label, text, type, want) => {
    expect(isRobotsFile(text, type)).toBe(want);
  });

  it('S 3 challenge page body at the robots address is a bot-check page', () => {
    expect(robotsBotCheck('<html><title>Just a moment...</title>')).toBe('just a moment');
  });

  it('S 3 script tag alone is not a challenge', () => {
    expect(robotsBotCheck('<html><head><script src="/captcha.js"></script></head><body>x</body></html>')).toBeNull();
  });

  it('G pt6 a real robots file naming a captcha path is not a bot-check page', () => {
    expect(robotsBotCheck('User-agent: *\nDisallow: /captcha/\n')).toBeNull();
  });
});

// S 1 and S 11 rows, with G's robots 204 and 206 and the page codes the map names that neither table had.
describe('answers: status maps (our choice; the standard reads any 4xx as no rules)', () => {
  it.each([
    [404, 'none'], [410, 'none'], [200, 'parse'],
    [429, 'LATER'], [500, 'LATER'], [408, 'LATER'],
    [400, 'FAULT'], [407, 'FAULT'], [204, 'FAULT'], [206, 'FAULT'],
    [401, 'HOLD'], [403, 'HOLD'], [451, 'NO'],
  ])('S 1 robots.txt %i -> %s', (status, want) => {
    expect(robotsStatus(status, false)).toBe(want);
  });

  // Settled: the research reader never followed a robots redirect (S 1 "301 -> FAULT, not followed");
  // criterion 3 takes the price script's rule, so a 3xx with a Location is followed (same site, https, 5 times).
  it('S 1 robots.txt 301 with a Location -> redirect; with none -> FAULT', () => {
    expect(robotsStatus(301, true)).toBe('redirect');
    expect(robotsStatus(301, false)).toBe('FAULT');
  });

  it.each([
    [451, true, 'NO'], [999, true, 'NO'], [401, false, 'NO'], [403, false, 'NO'], [406, false, 'NO'],
    [407, true, 'FAULT'], [400, false, 'FAULT'], [207, false, 'FAULT'],
    [522, true, 'LATER'], [500, false, 'LATER'], [502, false, 'LATER'], [429, false, 'LATER'], [408, false, 'LATER'],
    [202, false, 'LATER'], [206, false, 'LATER'],
    [404, false, 'GONE'], [410, false, 'GONE'], [204, false, 'GONE'], [205, false, 'GONE'],
    [200, false, 'ok'], [203, false, 'ok'],
    [302, true, 'redirect'], [302, false, 'HOLD'],
  ])('S 11 page %i (Location %s) -> %s', (status, hasLocation, want) => {
    expect(pageStatus(status, hasLocation)).toBe(want);
  });
});

describe("answers: our own gateway's refusal (our choice)", () => {
  const json = 'application/json';
  it.each([
    ['S 15 recognized', 403, json, '{"error":"e","message":"m","rule_name":"r","dashboard_url":"d","extra":1}', true],
    ['S 15 needs status 401 or 403', 200, json, '{"rule_name":"r","dashboard_url":"d"}', false],
    ['S 15 needs a json type', 403, 'text/html', '{"rule_name":"r","dashboard_url":"d"}', false],
    ['S 15 401 counts', 401, json, '{"rule_name":"r"}', true],
    ['S 15 404 does not', 404, json, '{"rule_name":"r"}', false],
    ['S 15 key rule_name alone', 403, json, '{"rule_name":"r"}', true],
    ['S 15 key dashboard_url alone', 403, json, '{"dashboard_url":"d"}', true],
    ['S 15 key connect_url alone', 403, json, '{"connect_url":"c"}', true],
    ['S 15 error app_not_connected alone', 403, json, '{"error":"app_not_connected"}', true],
    ['S 15 other error value and a message is the site', 403, json, '{"error":"nope","message":"m"}', false],
    ['S 15 cut body with no key is the site', 403, json, '{"message":"cut he', false],
    // Settled: the research reader searched a cut body as text; a body that is not whole JSON is now the site's.
    ['S 15 cut body is the site', 403, json, '{"connect_url":"c","message":"' + 'a'.repeat(65536), false],
    ['S 15 body that is no json is the site', 403, json, 'not json', false],
    ['S 15 json array is the site', 403, json, '[1]', false],
    ['S 15 json null is the site', 403, json, 'null', false],
    ['new: a json string is the site', 403, json, '"rule_name"', false],
    ['G v33-8 content type in capitals counts', 403, 'Application/JSON; charset=utf-8', '{"connect_url":"c"}', true],
  ] as const)('%s', (_label, status, type, body, want) => {
    expect(isOurGateway(status, type, body)).toBe(want);
  });
});

describe('answers: bot-check markers (our choice, a crude guess that can only stop)', () => {
  it.each([
    ['G captcha as a word', 'Please solve the CAPTCHA', 'captcha'],
    ['new: reCAPTCHA in visible text is not the word captcha','Protected by reCAPTCHA', null],
    ['G robot check', 'Robot Check', 'robot check'],
    ['G are you a robot', 'Are you a robot?', 'are you a robot'],
    ['G are you a human', 'are you a human', 'are you a human'],
    ['G and S verify you are human', 'Verify you are human', 'verify you are human'],
    ['G and S verify you are a human', 'verify you are a human', 'verify you are human'],
    ['G and S access denied', 'Access Denied', 'access denied'],
    ['G unusual traffic', 'unusual traffic from your network', 'unusual traffic'],
    ['S just a moment', 'Just a moment...', 'just a moment'],
    ['S cf-chl', 'cf-chl-bypass', 'cf-chl'],
    ['S a marker past the first 5,000 characters is not read', 'x'.repeat(5000) + 'captcha', null],
    ['S a page of 20,000 characters or more is not tested', 'captcha ' + 'x'.repeat(20000), null],
  ] as const)('%s', (_label, text, want) => {
    expect(botCheck(text)).toBe(want);
  });
});

describe('answers: html to visible text', () => {
  it('S 14 unclosed tag swallows the rest and keeps it raw', () => {
    expect(htmlText('keep <b>x</b> <a href="y')).toEqual({ text: 'keep x ', rest: '<a href="y' });
  });
  it('S 14 script and style blocks drop', () => {
    expect(htmlText('a<script>if(1<2){}</script>b<STYLE>p{}</style>c').text).toBe('a b c');
  });
  it('S 14 lone less-than stays text', () => {
    expect(htmlText('1 < 2 and 3 > 2').text).toBe('1 < 2 and 3 > 2');
  });
  it('new: a less-than at the very end stays text', () => {
    expect(htmlText('a <')).toEqual({ text: 'a <', rest: '' });
  });
  it('S 14 entities decode once', () => {
    expect(htmlText('&amp;lt; &lt;b&gt;').text).toBe('&lt; <b>');
  });
  it('S 14 numeric entities decode', () => {
    expect(htmlText('&#65;&#x42;&#X43; &#8217;').text).toBe('ABC ’');
  });
  it('S 14 bad numeric entities stay as written', () => {
    expect(htmlText('&#0; &#xD800; &#1114112; &#99999999;').text).toBe('&#0; &#xD800; &#1114112; &#99999999;');
  });
  it('S 14 numeric entity decodes once', () => {
    expect(htmlText('&#38;lt;').text).toBe('&lt;');
  });
  it('S 14 closed page not swallowed', () => {
    expect(htmlText('<p>hi</p>').rest).toBe('');
  });
  it('S 14 unclosed script swallows', () => {
    expect(htmlText('a<script>x').rest).toBe('<script>x');
  });
  it('S 14 comment drops to its own closing mark', () => {
    expect(htmlText('a<!-- x > y -->b').text).toBe('a b');
  });
  it('S 14 unclosed comment swallows', () => {
    expect(htmlText('a<!-- x > y')).toEqual({ text: 'a', rest: '<!-- x > y' });
  });
});

describe('answers: a site-written host in a message', () => {
  it('keeps plain hosts as they are', () => {
    expect(plainHost('www.example.org:8443')).toBe('www.example.org:8443');
  });
  it('replaces anything else with "?"', () => {
    expect(plainHost('a<b>"c')).toBe('a?b??c');
  });
  it('cuts a long host to its right end', () => {
    expect(plainHost('a'.repeat(3000) + '.other')).toBe('...' + 'a'.repeat(51) + '.other');
  });
});
