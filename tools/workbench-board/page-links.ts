/**
 * Whether a page of the plant site may be sent: it may not take the browser out of the tailnet, by a link or by an
 * automatic refresh, which no `Content-Security-Policy` stops. Pure: bytes in, the fault out.
 *
 * It does not parse HTML. It reads a strict subset in which every `<` starts a tag it checks, so a page cannot hide a
 * tag from it that a browser would see, and it refuses the rest. The policy covers what else could leave: forms,
 * frames, scripts, images and `<base>`.
 */

/** Space as HTML counts it; `\s` takes more. */
const S = '[ \\t\\r\\n\\f]';
const ATTRIBUTE = `${S}+([a-z_:][a-z0-9_:.-]*)(?:=("[^"<]*"|'[^'<]*'))?`;
const ATTRIBUTES = new RegExp(ATTRIBUTE, 'gi');
const TOKEN = new RegExp(
  '[^<]+|<!doctype html>|<!--[^<>]*-->|' + `</[a-z][a-z0-9-]*${S}*>|<[a-z][a-z0-9-]*((?:${ATTRIBUTE})*)${S}*/?>`,
  'iy',
);

/** `http-equiv` can refresh, `srcdoc` holds a page of its own, and `attributeName` lets an SVG animation set a link. */
const REFUSED = ['http-equiv', 'srcdoc', 'attributename'];

/** The tailnet of `<machine>.<tailnet>.ts.net:<port>`. Another tailnet is outside: Funnel can make its names public. */
const TAILNET = /^[^.]+(\.[^.]+\.ts\.net)(?::\d+)?$/;

function isInside(href: string, host: string): boolean {
  // A browser decodes `&#58;` to `:`; only `&amp;` is taken, and it changes no address's site.
  if (/&(?!amp;)/.test(href) || !URL.canParse(href, `https://${host}`)) return false;
  const url = new URL(href, `https://${host}`);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const tailnet = TAILNET.exec(host)?.[1];
  return url.host === host || (tailnet !== undefined && url.hostname.endsWith(tailnet));
}

/** Why the page may not be sent, or null. `host` is the board's own, `<name>:<port>`. */
export function pageFault(bytes: Buffer, host: string): string | null {
  let page: string;
  try {
    // A UTF-16 byte order mark would beat the charset the server sends; it is not UTF-8, so it ends here.
    page = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return 'not UTF-8';
  }
  for (let at = 0; at < page.length; at = TOKEN.lastIndex) {
    TOKEN.lastIndex = at;
    const token = TOKEN.exec(page);
    if (!token) return `markup the link check does not read: ${page.slice(at, at + 80)}`;
    for (const [, name, quoted = '""'] of (token[1] ?? '').matchAll(ATTRIBUTES)) {
      const attribute = name.toLowerCase();
      if (REFUSED.includes(attribute)) return `${attribute} is not allowed`;
      const value = quoted.slice(1, -1);
      if ((attribute === 'href' || attribute === 'xlink:href') && !isInside(value, host)) {
        return `a link out of the tailnet: ${value.slice(0, 80)}`;
      }
    }
  }
  return null;
}
