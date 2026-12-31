/**
 * The board's HTTP layer: one listener on 127.0.0.1, reached only through
 * Tailscale Serve. `/` is a shell that frames the PM's own static site, which
 * `/site/...` serves as bytes; `/plants` opens the plant page's author's own
 * site, served the same way; `/running` lists what the host has running. Four
 * routes write: `/move`, `/note` and `/running/stop`, which record a card move, a
 * note or a request to stop one running thing, sent by the owner from a page the
 * board renders, and the plant page's tap or undo, which passes the shared write guard.
 */
import fs from 'node:fs';
import http from 'node:http';

import { appendStopRequest, readHostList } from './host-files.js';
import {
  MOVE_BODY_CAP,
  MOVE_TOKEN_WORDS,
  type Plan,
  type Refusal,
  TOKEN_LIFE_MS,
  Tokens,
  isPageLoad,
  nextMove,
  planMove,
  renderConfirm,
  renderProblem,
  renderRecorded,
  renderRefused,
  requestRefusal,
  sha256,
  tooSoon,
} from './move.js';
import { recordLine } from './move-record.js';
import {
  NOTE_BODY_CAP,
  NOTE_LIFE_MS,
  NOTE_TOKEN_WORDS,
  type NotePlan,
  cleanNote,
  nextNote,
  notRecorded,
  noteRefusal,
  oneTicket,
  planNote,
  renderNoteForm,
  renderNoteProblem,
  renderNoteRecorded,
  renderNoteRefused,
} from './note.js';
import { pageFault } from './page-links.js';
import type { ParticleLifeConfig } from './particle-life.js';
import { readPlantStatus, readRecentTaps, recordTap } from './plant-share.js';
import { localIsoTime, renderPlants } from './plants.js';
import {
  STOP_TOKEN_WORDS,
  type StopPlan,
  asked,
  findStoppable,
  notAsked,
  renderAsked,
  renderRunning,
  renderStopConfirm,
  renderStopProblem,
  renderStopRefused,
  stopRefusal,
} from './running.js';
import { findItem, readSiteFile } from './workbench.js';

export interface BoardConfig {
  /** The one Host header served: the tailnet name with Serve's port, `<name>:<port>`. */
  host: string;
  /** The workbench folder: the item files, and the PM's site in `board-site/`. */
  workbench: string;
  /** The owner's Tailscale login: the only `Tailscale-User-Login` a write is taken from. */
  login: string;
  /** A folder no seat can write, holding `agent-share/plants/`. */
  plantsAnchor: string;
  /** A folder no seat can write, where `board/` records the moves, the notes and the stop requests. */
  exports: string;
  /** The file the host lists what is running in: its `data/running.json`. */
  runningList: string;
  log?: (line: string) => void;
  /** The clock, in milliseconds; tests set it. */
  now?: () => number;
}

/**
 * The settings from the environment (the unit's git-ignored EnvironmentFile; README.md).
 * Each is required: with no BOARD_HOST, a request with no Host header would match.
 */
export function readSettings(env: NodeJS.ProcessEnv): BoardConfig & { particleLife: ParticleLifeConfig } {
  const setting = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`workbench-board: ${name} is not set (see tools/workbench-board/README.md)`);
    return value;
  };
  return {
    host: setting('BOARD_HOST'),
    workbench: setting('BOARD_WORKBENCH'),
    login: setting('BOARD_LOGIN'),
    plantsAnchor: setting('BOARD_PLANTS_ANCHOR'),
    exports: setting('BOARD_EXPORTS'),
    runningList: setting('BOARD_RUNNING_LIST'),
    particleLife: {
      host: setting('BOARD_PARTICLE_LIFE_HOST'),
      exports: setting('BOARD_PARTICLE_LIFE_EXPORTS'),
    },
  };
}

/** On every response, whatever its route or status. No route sets a cookie. */
const ALWAYS = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };

/** `/plants/log`, the plant script and the stylesheet, and anything not routed. */
const SECURITY_HEADERS = {
  ...ALWAYS,
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
    "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
};

/** The shell: no script, one frame from this origin, never framed itself. */
const SHELL_HEADERS = {
  ...ALWAYS,
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; frame-src 'self'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
};

/** The PM's files: set here, so nothing the PM writes can loosen it. */
const SITE_HEADERS = {
  ...ALWAYS,
  'Content-Security-Policy':
    "default-src 'none'; style-src 'self'; img-src 'self'; script-src 'none'; form-action 'none'; " +
    "base-uri 'none'; frame-ancestors 'self'",
  // A tapped link out of the PM's site does not tell the other site the board's tailnet name.
  'Referrer-Policy': 'no-referrer',
};

/**
 * The plant site's files, set here for the same reason. They may load one script, by its full address, and that script
 * may reach the tap and the recent taps only: `connect-src 'self'` would let it reach `/move` too.
 */
function plantSiteHeaders(host: string): Record<string, string> {
  return {
    ...ALWAYS,
    'Content-Security-Policy':
      `default-src 'none'; script-src https://${host}/plant-taps.js; style-src 'self'; img-src 'self'; ` +
      `connect-src https://${host}/plants/tap https://${host}/plants/taps; form-action 'none'; ` +
      `base-uri 'none'; frame-ancestors 'none'`,
    'Referrer-Policy': 'no-referrer',
  };
}

/**
 * The confirm pages, the note page and their POSTs, and the list of what is running: top-level only, no script.
 * `same-origin` referrers keep a form POST's Origin the board's own instead of `null`.
 */
const FORM_HEADERS = {
  ...ALWAYS,
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'",
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Referrer-Policy': 'same-origin',
};

const SHELL =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>Workbench board</title><link rel="stylesheet" href="/board.css"></head><body class="shell">' +
  '<iframe sandbox="allow-top-navigation-by-user-activation" src="/site/index.html" title="Workbench board"></iframe>' +
  '</body></html>';

/** A folder of a seat's files, served as bytes at `prefix`. */
interface Site {
  /** Starts and ends with `/`. */
  prefix: string;
  /** The host's own path: a link here is followed, so any name a seat can replace goes in `folders`. */
  root: string;
  /** The way from `root` to the files; none of it is followed as a link. */
  folders: string[];
  headers: Record<string, string>;
  /** Why an `.html` file may not be sent, or null. */
  pageFault?: (bytes: Buffer) => string | null;
}

/** The bytes of a site's file; throws, saying why, when it may not be sent. */
function siteFile(site: Site, names: string[]): Buffer {
  const bytes = readSiteFile(site.root, [...site.folders, ...names]);
  const fault = names.at(-1)?.endsWith('.html') && site.pageFault?.(bytes);
  if (fault) throw new Error(`${names.join('/')}: ${fault}`);
  return bytes;
}

/** A site's files by extension; any other is not served. */
const SITE_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);

/** Below a site's prefix: one or more names of letters, digits, `.`, `_` and `-`, none starting with `.`; no `%`, no empty name. */
const SITE_PATH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

/** A write's body is one small JSON object. */
export const BODY_CAP = 256;

/**
 * Whether a POST may reach the plant tap. Serve replaces any identity header a
 * client sends with the sender's tailnet login, so through Serve the login
 * refuses everyone but the owner. A program that connects to the loopback
 * port directly can send any header; the bind and the seats' network keep it
 * out. The Origin and the content type stop a page elsewhere from posting
 * through the owner's browser.
 */
export function writeRefusal(
  headers: http.IncomingHttpHeaders,
  config: Pick<BoardConfig, 'host' | 'login'>,
): { status: number; error: string } | null {
  if (headers.origin !== `https://${config.host}`) return { status: 403, error: 'wrong origin' };
  if (headers['tailscale-user-login'] !== config.login) return { status: 403, error: "not the owner's login" };
  if (headers['content-type'] !== 'application/json') return { status: 415, error: 'not application/json' };
  if (headers['content-length'] === undefined) return { status: 411, error: 'no Content-Length' };
  if (Number(headers['content-length']) > BODY_CAP) return { status: 413, error: 'body too large' };
  return null;
}

const css = fs.readFileSync(new URL('./board.css', import.meta.url));
const plantsScript = fs.readFileSync(new URL('./plant-taps.js', import.meta.url));

/** `error` is for the log line: what the page could not show. */
type Route = (config: BoardConfig, now: () => number) => { type: string; body: string | Buffer; error?: string };

/** This listener's read routes, matched on the raw request path. Anything else is 404. */
const ROUTES = new Map<string, Route>([
  ['/', () => ({ type: 'text/html; charset=utf-8', body: SHELL })],
  ['/board.css', () => ({ type: 'text/css; charset=utf-8', body: css })],
  [
    '/plants/log',
    (config) => ({ type: 'text/html; charset=utf-8', body: renderPlants(readPlantStatus(config.plantsAnchor)) }),
  ],
  [
    '/plants/taps',
    (config, now) => ({
      type: 'application/json',
      body: JSON.stringify(readRecentTaps(config.plantsAnchor, new Date(now()))),
    }),
  ],
  [
    '/running',
    (config, now) => {
      const { list, error } = readHostList(config.runningList);
      return { type: HTML, body: renderRunning(list, now()), error };
    },
  ],
  ['/plant-taps.js', () => ({ type: 'text/javascript; charset=utf-8', body: plantsScript })],
]);

/** The headers of a route in ROUTES, where they are not SECURITY_HEADERS. */
const ROUTE_HEADERS = new Map<string, Record<string, string>>([
  ['/', SHELL_HEADERS],
  ['/running', FORM_HEADERS],
]);

type WriteRoute = (config: BoardConfig, body: string, now: () => number) => { status: number; reply: object };

/** The plant tap: reached only past writeRefusal. The form routes have their own checks. */
const WRITE_ROUTES = new Map<string, WriteRoute>([
  ['/plants/tap', (config, body, now) => recordTap(config.plantsAnchor, body, new Date(now()))],
]);

/** The line the server logs once it listens; deploy.sh reads the commit from its end. */
export function startLine(port: number, host: string, commit: string): string {
  return `workbench-board: listening on 127.0.0.1:${port} for ${host}, commit ${commit}`;
}

/** Node's own answer to a request it cannot parse, with the headers every answer carries. */
const CLIENT_ERROR =
  'HTTP/1.1 400 Bad Request\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\n' +
  'Content-Type: text/plain; charset=utf-8\r\nContent-Length: 12\r\nConnection: close\r\n\r\nbad request\n';

const HTML = 'text/html; charset=utf-8';
const TEXT = 'text/plain; charset=utf-8';

/** A form POST's answer: its page, and the reason the log line gets. */
interface Answer {
  status: number;
  page: string;
  error?: string;
}

/** A route whose GET renders a form with a token, and whose POST records what the owner sent. */
interface FormRoute {
  /** The page for what the address asks, or what is wrong with it; `error` is for the log, when it says more. */
  show: (query: URLSearchParams) => { page: string } | { problem: string; error?: string };
  /** The most a POST's body may hold, in bytes. */
  bodyCap: number;
  /** `body` is what arrived, cut at the cap when `over`. */
  post: (headers: http.IncomingHttpHeaders, body: Buffer, over: boolean) => Answer;
  renderProblem: (problem: string) => string;
  renderRefused: (refused: Refusal) => string;
}

/**
 * A POST's body. Past `cap` bytes it answers at once with the first `cap` and
 * keeps nothing more in memory, however much is still being sent.
 */
function readBody(req: http.IncomingMessage, cap: number, done: (body: Buffer, over: boolean) => void): void {
  const chunks: Buffer[] = [];
  let length = 0;
  const onEnd = () => done(Buffer.concat(chunks), false);
  const onData = (chunk: Buffer) => {
    chunks.push(chunk);
    length += chunk.length;
    if (length > cap) {
      // The stream keeps flowing with no listener, so the rest is read and dropped.
      req.off('data', onData).off('end', onEnd);
      done(Buffer.concat(chunks).subarray(0, cap), true);
    }
  };
  req.on('data', onData).on('end', onEnd);
}

export function createBoardServer(config: BoardConfig): http.Server {
  const log = config.log ?? ((line: string) => console.log(line));
  const now = config.now ?? Date.now;
  const moveTokens = new Tokens<Plan>(TOKEN_LIFE_MS, MOVE_TOKEN_WORDS);

  /** A POST to `/move`, past its token: every check, then the copy and the line. */
  function postMove(headers: http.IncomingHttpHeaders, body: Buffer, over: boolean): Answer {
    const refused = (refusal: Refusal) => ({
      status: refusal.status,
      page: renderRefused(refusal),
      error: refusal.reason,
    });
    const at = now();
    const form = new URLSearchParams(body.toString('utf8'));
    const token = form.get('token');
    if (!token) return refused({ status: 400, reason: 'no token', page: 'The tap carried no confirm.' });
    const taken = moveTokens.take(token, at);
    if ('refusal' in taken) return refused(taken.refusal);
    if (over) return refused({ status: 413, reason: 'body too large', page: 'The tap carried too much.' });
    if (!form.has('tick')) return refused({ status: 400, reason: 'not ticked', page: 'The box was not ticked.' });
    const fault = tooSoon(taken.renderedAt, at) ?? requestRefusal(headers, config);
    if (fault) return refused(fault);
    const found = findItem(config.workbench, taken.plan.item);
    const changed = (reason: string) =>
      refused({ status: 409, reason, page: 'The item changed since the page was shown.' });
    if (found.length !== 1) return changed('item file changed');
    if ('fault' in found[0]) return changed(found[0].fault);
    const file = found[0].bytes;
    if (sha256(file) !== taken.plan.sha256) return changed('item file changed');
    const date = new Date(at);
    const time = localIsoTime(date, -date.getTimezoneOffset());
    const login = config.login;
    const result = recordLine(config.exports, 'moves.jsonl', { folder: 'confirmed', bytes: file }, (moves) =>
      nextMove(moves, taken.plan, login, time),
    );
    if ('refusal' in result) return refused(result.refusal);
    return { status: 200, page: renderRecorded(result.line) };
  }

  const noteTokens = new Tokens<NotePlan>(NOTE_LIFE_MS, NOTE_TOKEN_WORDS);

  /** A POST to `/note`. The request is checked before the token, so any later refusal can show the text back. */
  function postNote(headers: http.IncomingHttpHeaders, body: Buffer, over: boolean): Answer {
    const refused = (refusal: Refusal, typed?: string, fresh?: string): Answer => ({
      status: refusal.status,
      page: renderNoteRefused(refusal, typed, fresh),
      error: refusal.reason,
    });
    if (over) {
      const page = 'The note is far too long. Press Back to copy your text.';
      return refused({ status: 413, reason: 'body too large', page });
    }
    const fault = requestRefusal(headers, config);
    if (fault) return refused(fault);
    const form = new URLSearchParams(body.toString('utf8'));
    const typed = form.get('text') ?? '';
    const at = now();
    const taken = noteTokens.take(form.get('token') ?? '', at);
    if ('refusal' in taken) return refused(taken.refusal, typed, form.get('on') ?? '');

    const { plan } = taken;
    const spent = (refusal: Refusal, fresh?: string): Answer => {
      plan.outcome = notRecorded(refusal.page);
      return refused(refusal, typed, fresh);
    };
    // A new note page is linked only where it would work: not while the workbench cannot be read.
    let failing: { page: string; fresh?: string } = { page: 'The board could not read the workbench.' };
    try {
      const ticket = oneTicket(plan.item, (id) => findItem(config.workbench, id));
      if ('problem' in ticket) return spent({ status: 409, reason: ticket.problem, page: ticket.problem });
      const text = cleanNote(typed);
      const unfit = noteRefusal(text);
      if (unfit) return spent(unfit, plan.item);
      const date = new Date(at);
      const time = localIsoTime(date, -date.getTimezoneOffset());
      failing = { page: 'The board could not write it to the file.', fresh: plan.item };
      const result = recordLine(config.exports, 'notes.jsonl', null, (notes) =>
        nextNote(notes, { time, item: plan.item, login: config.login, text }),
      );
      if ('refusal' in result) return spent(result.refusal);
      plan.outcome = `recorded, as note #${result.line.n}.`;
      return { status: 200, page: renderNoteRecorded(result.line) };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return spent({ status: 500, reason, page: failing.page }, failing.fresh);
    }
  }

  const stopTokens = new Tokens<StopPlan>(TOKEN_LIFE_MS, STOP_TOKEN_WORDS);

  /** A POST to `/running/stop`. The request is checked before the token, as for a note. */
  function postStop(headers: http.IncomingHttpHeaders, body: Buffer, over: boolean): Answer {
    const refused = (refusal: Refusal): Answer => ({
      status: refusal.status,
      page: renderStopRefused(refusal),
      error: refusal.reason,
    });
    if (over) return refused({ status: 413, reason: 'body too large', page: 'The tap carried too much.' });
    const fault = requestRefusal(headers, config);
    if (fault) return refused(fault);
    const form = new URLSearchParams(body.toString('utf8'));
    const taken = stopTokens.take(form.get('token') ?? '', now());
    if ('refusal' in taken) return refused(taken.refusal);

    const { plan, renderedAt } = taken;
    const spent = (refusal: Refusal): Answer => {
      plan.outcome = notAsked(refusal.page);
      return refused(refusal);
    };
    const early = tooSoon(renderedAt, now());
    if (early) return spent(early);
    if (!form.has('tick')) return spent({ status: 400, reason: 'not ticked', page: 'The box was not ticked.' });
    // Read before the clock, so a list written in between is not from the future.
    const { list, error } = readHostList(config.runningList);
    const at = now();
    const refusal = stopRefusal(list, plan.entry, at);
    if (refusal) return spent({ ...refusal, reason: error ?? refusal.reason });
    const { id, kind, seat } = plan.entry;
    try {
      appendStopRequest(config.exports, { time: new Date(at).toISOString(), id, kind, seat, login: config.login });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return spent({ status: 500, reason, page: 'The board could not write the request.' });
    }
    plan.outcome = asked(at);
    return { status: 200, page: renderAsked(plan.entry, at) };
  }

  const forms = new Map<string, FormRoute>([
    [
      '/move',
      {
        show: (query) => {
          const plan = planMove(query, (id) => findItem(config.workbench, id));
          return 'problem' in plan ? plan : { page: renderConfirm(plan, moveTokens.issue(plan, now())) };
        },
        bodyCap: MOVE_BODY_CAP,
        post: postMove,
        renderProblem,
        renderRefused,
      },
    ],
    [
      '/note',
      {
        show: (query) => {
          const plan = planNote(query, (id) => findItem(config.workbench, id));
          return 'problem' in plan
            ? plan
            : { page: renderNoteForm(plan, noteTokens.issue({ item: plan.item }, now())) };
        },
        bodyCap: NOTE_BODY_CAP,
        post: postNote,
        renderProblem: renderNoteProblem,
        renderRefused: renderNoteRefused,
      },
    ],
    [
      '/running/stop',
      {
        show: (query) => {
          const { list, error } = readHostList(config.runningList);
          const found = findStoppable(list, query.get('id') ?? '', now());
          return 'refusal' in found
            ? { problem: found.refusal.page, error }
            : { page: renderStopConfirm(found.entry, stopTokens.issue({ entry: found.entry }, now())) };
        },
        bodyCap: MOVE_BODY_CAP,
        post: postStop,
        renderProblem: renderStopProblem,
        renderRefused: renderStopRefused,
      },
    ],
  ]);

  const plantSite: Site = {
    prefix: '/plants/site/',
    root: config.plantsAnchor,
    folders: ['agent-share', 'plants', 'site'],
    headers: plantSiteHeaders(config.host),
    pageFault: (bytes) => pageFault(bytes, config.host),
  };
  const sites: Site[] = [
    { prefix: '/site/', root: config.workbench, folders: ['board-site'], headers: SITE_HEADERS },
    plantSite,
  ];

  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    const [formPath] = url.split('?', 1);
    const form = forms.get(formPath);
    const site = sites.find(({ prefix }) => url.startsWith(prefix));
    const policy = form ? FORM_HEADERS : (site?.headers ?? ROUTE_HEADERS.get(url) ?? SECURITY_HEADERS);
    const respond = (status: number, type: string, body: string | Buffer): void => {
      res.writeHead(status, { ...policy, 'Content-Type': type });
      res.end(body);
    };
    // One line per request, from the headers only; JSON keeps a header's newline from forging a line.
    // On close rather than finish, so a request the client abandons is logged too.
    let error: string | undefined;
    res.on('close', () =>
      log(
        JSON.stringify({
          method: req.method,
          url,
          status: res.writableFinished ? res.statusCode : undefined,
          host: req.headers.host,
          origin: req.headers.origin,
          login: req.headers['tailscale-user-login'],
          forwardedFor: req.headers['x-forwarded-for'],
          secFetchSite: req.headers['sec-fetch-site'],
          secFetchUser: req.headers['sec-fetch-user'],
          error: res.writableFinished ? error : 'request aborted',
        }),
      ),
    );
    if (req.headers.host !== config.host) return respond(421, TEXT, 'wrong host\n');

    if (site) {
      if (req.method !== 'GET') return respond(405, TEXT, 'GET only\n');
      const names = SITE_PATH.exec(url.slice(site.prefix.length))?.[0].split('/') ?? [];
      const type = SITE_TYPES.get(/\.[^.]*$/.exec(names.at(-1) ?? '')?.[0] ?? '');
      if (!type) return respond(404, TEXT, 'not found\n');
      let bytes: Buffer;
      try {
        bytes = siteFile(site, names);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        return respond(404, TEXT, 'not found\n');
      }
      return respond(200, type, bytes);
    }

    if (form) {
      if (req.method === 'GET') {
        if (!isPageLoad(req.headers)) {
          error = 'not a page load';
          return respond(400, HTML, form.renderProblem('Open this page from the board.'));
        }
        let shown: ReturnType<FormRoute['show']>;
        try {
          shown = form.show(new URLSearchParams(url.slice(formPath.length)));
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          return respond(500, HTML, form.renderProblem('The board could not read the workbench.'));
        }
        if ('problem' in shown) {
          error = shown.error ?? shown.problem;
          return respond(400, HTML, form.renderProblem(shown.problem));
        }
        return respond(200, HTML, shown.page);
      }
      if (req.method !== 'POST') return respond(405, TEXT, 'GET or POST only\n');
      readBody(req, form.bodyCap, (body, over) => {
        let answer: Answer;
        try {
          answer = form.post(req.headers, body, over);
        } catch (err) {
          answer = {
            status: 500,
            page: form.renderRefused({ status: 500, reason: '', page: 'The board hit an error.' }),
            error: err instanceof Error ? err.message : String(err),
          };
        }
        error = answer.error;
        respond(answer.status, HTML, answer.page);
      });
      return;
    }

    // No cross-origin request is ever answered, so no preflight either.
    if (req.method === 'OPTIONS') return respond(405, TEXT, 'no OPTIONS\n');
    if (req.method === 'POST') {
      const refusal = writeRefusal(req.headers, config);
      if (refusal) return respond(refusal.status, 'application/json', JSON.stringify({ error: refusal.error }));
      const write = WRITE_ROUTES.get(url);
      if (!write) return respond(404, 'application/json', JSON.stringify({ error: 'not found' }));
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        try {
          const { status, reply } = write(config, Buffer.concat(chunks).toString('utf8'), now);
          respond(status, 'application/json', JSON.stringify(reply));
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          respond(500, 'application/json', JSON.stringify({ error: 'not recorded' }));
        }
      });
      return;
    }
    if (url === '/plants') {
      let to = `${plantSite.prefix}index.html`;
      try {
        siteFile(plantSite, ['index.html']);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        to = '/plants/log';
      }
      res.writeHead(302, { ...policy, Location: to });
      res.end();
      return;
    }
    const route = ROUTES.get(url);
    if (!route) return respond(404, TEXT, 'not found\n');
    let page: ReturnType<Route>;
    try {
      page = route(config, now);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return respond(500, TEXT, 'board unavailable\n');
    }
    error = page.error;
    respond(200, page.type, page.body);
  });

  // Node answers a request it cannot parse before the handler sees it; this logs it and answers with the usual headers.
  server.on('clientError', (err: NodeJS.ErrnoException, socket) => {
    log(JSON.stringify({ clientError: err.code, time: new Date(now()).toISOString() }));
    socket.end(CLIENT_ERROR);
  });
  return server;
}
