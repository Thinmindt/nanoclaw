import { describe, expect, it } from 'vitest';

import { HOST } from './harness.js';
import { pageFault } from './page-links.js';

const fault = (page: string, host = HOST) => pageFault(Buffer.from(page), host);

describe('pageFault', () => {
  it('passes a page like the plant agent writes', () => {
    const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Plants &amp; jobs</title>
<link rel="stylesheet" href="/plants/site/style.css"><script src="/plant-taps.js" defer></script></head>
<body data-folded-through="2026-12-24T12:51:32-08:00"><!-- the timeline -->
<a href="/plants/site/fern.html">Fern</a> <a href='mint.html#log'>Mint</a> <a href="/plants">Back</a>
<button type="button" data-plant="fern" data-type="check" data-obs="wet" aria-label="Fern: Still wet">Still wet</button>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><path d="M0 0L9 9" stroke-width="2"/></svg><br/>
</body></html>`;
    expect(fault(page)).toBeNull();
  });

  it.each([
    'https://board.example.ts.net:8444/plants/log',
    'https://nas.example.ts.net/',
    'http://NAS.example.ts.net:8080/a?b=1&amp;c=2',
    '//nas.example.ts.net/a',
  ])('allows a link inside the tailnet: %s', (href) => {
    expect(fault(`<a href="${href}">x</a>`)).toBeNull();
  });

  it.each([
    'https://example.com/?soil=dry',
    '//example.com/',
    '/\\example.com/',
    ' \thttps://example.com/',
    'ht\ntps://example.com/',
    'https&#58;//example.com/',
    'https&colon;//example.com/',
    'https://board.other.ts.net/',
    'https://nas.example.ts.net.example.com/',
    'https://nas.example.ts.net@example.com/',
    'https://nasexample.ts.net/',
    'https://192.0.2.1/',
    // Its host is inside; Chrome on Android can open the fallback.
    'intent://nas.example.ts.net/#Intent;scheme=https;S.browser_fallback_url=https%3A%2F%2Fexample.com;end',
    'https://[',
  ])('refuses a link out of the tailnet: %j', (href) => {
    expect(fault(`<a href="${href}">x</a>`)).toContain('a link out of the tailnet');
  });

  it.each([
    ["<A CLASS='x' HREF='https://example.com/'>x</A>", 'a link out of the tailnet'],
    ['<svg><a xlink:href="https://example.com/">x</a></svg>', 'a link out of the tailnet'],
    ['<link rel="dns-prefetch" href="https://example.com/">', 'a link out of the tailnet'],
    ['<meta http-equiv="refresh" content="0;url=https://example.com/">', 'http-equiv'],
    ['<META HTTP-EQUIV="re&#102;resh" CONTENT="0">', 'http-equiv'],
    ['<iframe srcdoc="&lt;a href=https://example.com target=_top>"></iframe>', 'srcdoc'],
    ['<svg><a><animate attributeName="href" to="https://example.com/"/></a></svg>', 'attributename'],
  ])('refuses each way to carry an address out: %s', (page, reason) => {
    expect(fault(page)).toContain(reason);
  });

  // Each holds a link or a refresh a browser would act on, in a place a looser reader could take for text.
  it.each([
    '<a href=https://example.com/>x</a>',
    '<a class="x"href="https://example.com/">x</a>',
    '<a/href="https://example.com/">x</a>',
    '<a x/href="https://example.com/">x</a>',
    '<a href = "https://example.com/">x</a>',
    '<title><p title="</title><a href=https://example.com/>">',
    `<title><p title='</title><a href="https://example.com/">x</a>'>`,
    '<!--><a href="https://example.com/">x</a>-->',
    '<!-- --!><a href="https://example.com/">x</a> -->',
    '<![CDATA[><a href="https://example.com/">x</a>]]>',
    '<?x ><a href="https://example.com/">x</a>?>',
  ])('refuses markup outside the subset it reads: %s', (page) => {
    expect(fault(page)).toContain('markup the link check does not read');
  });

  it('refuses a page in UTF-16, which its byte order mark would make a browser read', () => {
    const page = Buffer.from('\ufeff<a href="https://example.com/">x</a>', 'utf16le');
    expect(pageFault(page, HOST)).toBe('not UTF-8');
  });

  it("allows only the board's own address when its host names no tailnet", () => {
    expect(fault('<a href="https://localhost:8444/a">x</a>', 'localhost:8444')).toBeNull();
    expect(fault('<a href="https://nas.example.ts.net/">x</a>', 'localhost:8444')).toContain('out of the tailnet');
  });
});
