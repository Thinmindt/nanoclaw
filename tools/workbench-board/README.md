# Workbench board

The Project Manager's board for the owner's phone and desk. The PM writes the board itself, as a static
site; this server shows it and records the card moves and the notes the owner sends. It also lists what the
host has running, and passes on the owner's requests to stop one entry. And it serves the plant
page, which another agent writes the same way, and records its taps. It listens on `127.0.0.1:8792`
only and is reached through Tailscale Serve on Windows, tailnet only. The same program serves
[Particle Life](#particle-life) on a second port, `127.0.0.1:8793`; the rest of this page is about the first.

| Route | What it does |
|-------|--------------|
| `GET /` | A shell page with no script and one frame: `<iframe sandbox="allow-top-navigation-by-user-activation" src="/site/index.html">`. Its policy allows frames from this origin only, and nothing may frame it. |
| `GET /site/<path>` | The bytes of `board-site/<path>` in the workbench, the PM's generated site. |
| `GET /move?item=<id>&to=<state>` | The confirm page, rendered by the host from the item file. |
| `POST /move` | Records the move that page showed. |
| `GET /note?on=<id>` | The note page: one ticket's title and a box to write in, rendered by the host. |
| `POST /note` | Records the note. |
| `GET /running` | What the host has running, and when that list was written. |
| `GET /running/stop?id=<id>` | The confirm page for stopping one entry of that list. |
| `POST /running/stop` | Asks the host to stop the entry that page showed. |
| `GET /plants` | Sends the browser to `/plants/site/index.html`, or to `/plants/log` when that file cannot be served. |
| `GET /plants/site/<path>` | The bytes of `agent-share/plants/site/<path>`, the plant page its author lays out. |
| `GET /plants/log` | The board's own plant page: a card per plant, and buttons. |
| `POST /plants/tap` | Records a tap from either plant page, or an undo. |
| `GET /plants/taps` | The page taps of the last 24 hours, as JSON. |
| `GET /plant-taps.js` | The script both plant pages load: it posts the taps, and on the author's page marks cards, lists the recent taps and offers Undo. |
| `GET /board.css` | The stylesheet of the shell, the confirm and note pages, `/running` and `/plants/log`. |

Any other path is 404. `/site/<path>` and `/plants/site/<path>` serve files and answer 405 to anything but GET.
`/move`, `/note` and `/running/stop` answer 405 to anything but GET and POST. A POST to any other path meets the plant tap's checks
first, so it can get 403, 415, 411 or 413 before the 404. OPTIONS is 405 everywhere. Every request is answered for the one Host
`BOARD_HOST` only (421 otherwise). Every answer the board writes, its 400 to a request Node cannot parse
included, carries `nosniff` and `no-store`. The few answers Node writes by itself, such as a 417 to an
unknown `Expect` header, carry neither. No response sets a cookie, and each request logs one JSON line from
its headers (with `Sec-Fetch-Site` and `Sec-Fetch-User`), never its body. The line holds an `error` when the
confirm page, a move, the note page, a note or a stop is refused, a file of either site cannot be read or a plant page
fails its link check (`/plants` then opens `/plants/log`, and the line says why), or the board cannot read or write what it
needs; a refused plant tap (a missing `inbox.jsonl` included, answered 409), a wrong Host or method, and an
unknown path log none. It holds `request aborted` when the client leaves before the answer.

## The PM's site

`/site/` serves files under `board-site/` in the workbench as bytes, GET only. Names are letters, digits,
`.`, `_` and `-`, none starting with `.`; a path with `%`, `..` or an empty segment is 404. Only `.html`,
`.css`, `.png` and `.webp` are served, each with its fixed type; a file over 2 MiB is refused. No name
below the workbench root is followed as a symlink: `board-site` itself, a folder in it, or a file that is
a link is 404, as is anything that is not a regular file. Every response carries

```
default-src 'none'; style-src 'self'; img-src 'self'; script-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'
```

set by the server, so nothing in a file can loosen it: the PM's pages run no script, post no form and
load nothing from elsewhere. The shell and these files are also sent with `Referrer-Policy: no-referrer`,
so a link tapped out of the site does not tell the other site the board's name. With `board-site` or its
`index.html` missing, `/` still shows the shell.

## Moving a card

A card's link in the PM's site, `/move?item=<id>&to=<state>` with `target="_top"`, opens the confirm page
in place of the board. The page shows the state the item moves to (and, for Agreed or ToDo, that the move
is an approval), its current state, its id and its title, all read by the host from
`projects/<project>/items/<id>.md`. The id must match `^[a-z0-9-]+-[0-9]+$` and name exactly one item file
of at most 256 KiB; the target must be one of the workbench states and not the current one. The title keeps
letters, accents, numbers, punctuation, symbols and spaces (any other kind becomes a plain one), minus what
Unicode calls default ignorable (zero-width characters, for one) and the blank U+2800; it is cut at 120
characters, and something must be left to read. Otherwise the page says what is wrong and has no button.

A request that is not a page load (its `Sec-Fetch-Dest` present and not `document`, as for an image or a
frame) gets a 400 and no token, so a page cannot push the owner's token out of the store. The page does not
ask for `Sec-Fetch-User`, which the POST needs: desktop Chrome and Edge 159, run headless, left it out when a
card was clicked in the shell's sandboxed frame.

Above the page's button is a box to tick. The button is hidden, its space kept, until the box is ticked; it
then fades in over a second and takes no tap until it has. So repeated taps on a link that was where the
button lands hit nothing, and a quick run of taps down the screen ticks the box at most. That second is the
page's own: the server checks that the box was ticked, not when. A slow run of taps down the screen, a second
or more apart, can still tick the box and then hit the button.

The form posts a token and the tick. The token is bound to the item file's sha256 as shown; the server holds
16 tokens in memory, each for 10 minutes, and a restart forgets them. Once its body has ended or passed
4 KiB, a POST spends the token named by the first `token` field in its first 4 KiB, if the server holds it,
whatever happens after. A POST whose first 4 KiB has no token, or whose first token is one the server does
not hold, spends nothing: a client other than the confirm page could put the real token later in the body,
and that token stays good for its own page. A POST is refused when:

- its token is missing, unknown, already used, expired, dropped from the store, or from before a restart;
- its body is over 4 KiB;
- the box was not ticked;
- it comes less than 1 s after the page was rendered;
- `Sec-Fetch-Site` is missing or not `same-origin`, or `Sec-Fetch-User` is not `?1`;
- `Origin` is not exactly `https://<BOARD_HOST>`;
- `Tailscale-User-Login` is not `BOARD_LOGIN`;
- the item file changed by a byte since the page, is gone, or cannot be read (the read error is logged);
- 20 moves are already recorded today, by the host's local clock.

The confirm page is sent with `Referrer-Policy: same-origin`, so the form's `Origin` is the board's own
rather than `null`, and with `frame-ancestors 'none'` and `Cross-Origin-Opener-Policy: same-origin`.

A move that passes is recorded in `board/` under `BOARD_EXPORTS`: first a copy of the item file as
shown, `confirmed/<n>.md`, then one line in `moves.jsonl`:

```
{"n":1,"time":"2026-12-20T09:30:01-08:00","item":"nanoclaw-1","from":"ToDo","to":"In progress","login":"<login>","sha256":"<hex>"}
```

Numbers start at 1 and follow the file's last line, across restarts. A step that fails leaves no line
without its copy (a copy with no line is a move that failed, replaced by the next move, which takes its
number), and the page says the move was not recorded. A copy counts only once a line names its number.
A line that does not parse stops every later move with a 500 until it is taken out of the file. The server never edits an item file: the PM reads
`moves.jsonl` and `confirmed/` through its read-only exports mount, applies each move to its own records,
and regenerates the site.

`Serve` replaces any `Tailscale-User-Login` a client sends with the sender's tailnet login, so through
Serve only a device signed in as the owner can move a card or write a note. A program that connects to
`127.0.0.1:8792` directly can send any header: the loopback bind and the seats' network keep it out.

## Writing a note

`/note?on=<id>`, linked from a ticket's page with `target="_top"`, opens a page with the ticket's id and title,
a text box and Send. The id must name exactly one item file, as for a move; otherwise the page says what is
wrong and has no box. The page has no script, and the confirm page's headers and page-load rule. A note is a
question or context for the PM: it approves nothing, and no other text in the address is used.

A note keeps what a title keeps, plus line breaks, tabs, and two characters that show nothing by themselves,
wherever they are: the joiner (U+200D) and U+FE0F, which emoji are built with. A CRLF, which is how a browser
sends a line break, becomes one LF. The note is then counted: 2,000 characters at most.

The page's token is good on `/note` only, for 30 minutes, once; the server holds 16 of them apart from the
moves'. A POST is checked in this order, and the first fault answers:

| Fault | The page | Token |
|-------|----------|-------|
| Its body is over 32 KiB | says to press Back to copy the text | not spent |
| `Sec-Fetch-Site`, `Sec-Fetch-User`, `Origin` or `Tailscale-User-Login` is wrong, as for a move | does not show the text | not spent |
| Its token is missing or unknown (a restart forgets them) | shows the text, links a new note page | none to spend |
| Its token was already used | shows the text, links a new note page, and says what the first tap did | already spent |
| Its token is older than 30 minutes | shows the text, links a new note page | spent |
| The ticket is gone, on two files, or it or the workbench cannot be read | shows the text | spent |
| It is empty once cleaned, or over 2,000 characters | shows the text, links a new note page | spent |
| 30 notes are already recorded today, by the host's local clock | shows the text | spent |
| The line cannot be written | shows the text, links a new note page | spent |

A ticket that changed while the owner was writing is no fault. A note that passes adds one line to
`board/notes.jsonl` under `BOARD_EXPORTS`, and its page shows the text back and links to the ticket:

```
{"n":1,"time":"2026-12-28T09:30:01-08:00","item":"nanoclaw-1","login":"<login>","text":"<the note>"}
```

`n` is one past the larger of the file's line count and its highest number. A line that does not parse is
passed over, and after a last line cut short the next note starts a line of its own; neither stops a move.
The text is in no log line.

## Stopping something that is running

`/running`, linked from the PM's site with `target="_top"`, shows the host's list of what is running,
`data/running.json`, which the host writes every 5 seconds.
Any device that can open the board can read it. A playground run shows its seat, id, start, time limit and device; a
conversation its seat and the name the host gives it (its room and thread, or its task), or its id when the name is
empty. Each is working or idle, and has a stop time once a stop has been asked for. Seats and names lose what a title
loses. The list, the confirm page and its answers have the move page's headers, so none loads a script, and the list
does not refresh itself.

A time is fresh when it is 0 to 30 seconds old. The list holds two: when the host wrote it, and when the host last
looked for stop requests. The first row that fits decides:

| The list | The last look | The page |
|----------|---------------|----------|
| Missing, a link, over 2 MiB, or not a list | any | "The host isn't answering", no entries; the log line says why |
| Not fresh | any | "The host isn't answering", the list's time, the old entries, no Stop link |
| Fresh, nothing on it | any | "Nothing running", the list's time |
| Fresh | not fresh | The entries, "The host isn't taking stop requests", no Stop link |
| Fresh | fresh | The entries, with a Stop link on each that is working and has no stop time |

The link opens a confirm page that names the entry and says what a stop does. It has the move page's box, button and
page-load rule, and opens only for an entry that would have a link; otherwise it gives the reason and has no button.
Its token holds the entry as shown and is good on `/running/stop` only, for 10 minutes, once; the server holds 16 of
them apart from the moves' and the notes'. A POST is checked in this order, and the first fault answers:

| Fault | Token |
|-------|-------|
| Its body is over 4 KiB | not spent |
| `Sec-Fetch-Site`, `Sec-Fetch-User`, `Origin` or `Tailscale-User-Login` is wrong, as for a move | not spent |
| Its token is missing or unknown | none to spend |
| Its token was already used: the page says what the first tap did | already spent |
| Its token is older than 10 minutes | spent |
| It comes less than 1 s after the page was rendered | spent |
| The box was not ticked | spent |
| The list or the last look, read again now, is not fresh | spent |
| The entry is not on the list, has a stop time, or is idle | spent |
| Its kind, seat, start or name is not what the page showed | spent |
| The line cannot be written | spent |

A stop that passes adds one line to `board/stop-requests.jsonl` under `BOARD_EXPORTS`:

```
{"time":"2026-12-30T17:30:01.000Z","id":"<the entry's id>","kind":"playground run","seat":"<seat>","login":"<login>"}
```

There is no daily cap. The host reads that file every 5 seconds, warns the entry and stops it 5 minutes later; a
taken request shows on `/running` as a stop time. The board asks and never learns more than the list says: it does
not open the host's command socket or run `ncl`. The host's half, and what a stop does, are in the `add-playground`
skill (`.claude/skills/add-playground/SKILL.md`, "What is running, and stopping one entry"). The host takes requests
only when its `RUNNING_STOP_REQUESTS` names this same file; a mistyped path looks like no requests at all.

## The plant page

`/plants` opens the plant page its author lays out, `agent-share/plants/site/index.html`, with no frame. When that
file is missing, over 2 MiB, behind a link, refused by the link check below or cannot be read, `/plants` opens
`/plants/log` instead, and the log line says why.
The files are served by the rules of the PM's site (GET only, names, types, size, no symlinks), from their own
folder, and nothing else in `agent-share` has an address. Every response carries

```
default-src 'none'; script-src https://<BOARD_HOST>/plant-taps.js; style-src 'self'; img-src 'self'; connect-src https://<BOARD_HOST>/plants/tap https://<BOARD_HOST>/plants/taps; form-action 'none'; base-uri 'none'; frame-ancestors 'none'
```

and `Referrer-Policy: no-referrer`. So a page there runs the board's own script and no other, posts no form, and
its script reaches two addresses only: the tap, and the list of recent taps. A link on it can still open any page of the board, the confirm page included,
which records nothing until the owner ticks its box and taps its button.

No policy stops a link or an automatic refresh, and either could carry text to another site in its address. So
the server reads each `.html` file of this folder before it sends it (`page-links.ts`), and answers 404 for one that:

- links out of the tailnet. A link may go to the board, or by `http` or `https` to a full name in the board's
  own tailnet, such as `https://nas.<tailnet>.ts.net/`. The tailnet is read from `BOARD_HOST`. Short names, numeric
  addresses, other tailnets, and `mailto:` or `tel:` links are refused;
- holds an `http-equiv`, a `srcdoc` or an SVG `attributeName`, the ways to refresh, to hold a page inside the page
  and to change a link by animation;
- is not UTF-8, or has markup outside the plain HTML described below, which could hide a link from the check.

What a page inside the tailnet does next is not checked, nor is a redirect it answers with.

### Writing the page

What the page's author needs. The files go in `agent-share/plants/site/`: `.html`, `.css`, `.png` and `.webp`, at
most 2 MiB each. Links may be relative (`fern.html`), absolute (`/plants/site/fern.html`), or go to another
machine of the tailnet by its full name.

One fault and the whole page is refused, so write plain HTML:

- Quote every attribute's value, with no space around the `=`, and put a space before each attribute.
- Write `<` as `&lt;` in text and in values. In a link's address, `&amp;` is the only `&` form taken.
- `<!doctype html>` is the only doctype taken. No `<` or `>` inside a comment, and no `CDATA`.
- No `<meta http-equiv>`: the server sends the headers.

| Address | What it is |
|---------|------------|
| `/plants` | The way in: opens `/plants/site/index.html` |
| `/plants/site/<file>` | A file of the folder |
| `/plants/log` | The board's own page, for when the author's is broken |
| `/plant-taps.js` | The script that makes the buttons work |
| `/plants/taps` | The page taps of the last 24 hours, as JSON, for that script |

A page with buttons loads the script once, in its head, and writes each button as plain HTML, anywhere on the page:

```html
<script src="/plant-taps.js" defer></script>
<button type="button" data-plant="pothos" data-type="check" data-obs="wet">Still wet</button>
```

| `data-type` | `data-plant` | `data-obs` |
|-------------|--------------|------------|
| `water` | a plant in `status.json` | leave the attribute out |
| `check` | a plant in `status.json` | `bone_dry`, `dry`, `slightly_dry`, `moist` or `wet` |
| `feed` | a plant in `status.json`, never `house` or `jars` | leave it out |
| `refresh` | `jars` | leave it out |
| `photos` | `house` | leave it out |
| `done` | a plant in `status.json` | leave it out, and give the job's id in `data-item` |

A `done` marks a planned one-off job, such as repotting. Its id is 1 to 64 lowercase letters, digits and hyphens, stays
with the job for life and is never used again. The server doesn't know the jobs: the fold refuses an id it has no job for.

The server refuses any other tap, any past the day's 50th, the same tap on the same plant within 10 seconds, and a
second `done` for one id within 24 hours. The last two are taken if the first was undone.

The message is shown in the element with the id `tap-status`, or, on a page without one, in a line at the bottom of
the screen. It names the tap and the plant:

- "Recorded" gives the button's text and the plant's name in `status.json`.
- "Sending", "Not recorded" and "No answer" give the button's text and the first `h3` of the `article` around it.
- An undo's messages and "Already recorded" give a fixed word for the tap, such as "Dry" or "Jars refreshed", and the
  plant's name in `status.json`. A `done` adds its job's id: "Done (fern-repot-2027)". The list of recent taps does the same.

Without that name or `h3`, it is the plant's id. "Recorded" clears after 5 seconds; a refused or unanswered tap's message
stays until the next tap, and so does an undo's.

#### Cards, Undo and the recent taps

Between a tap and the author's next fold, the script shows the tap on the page. A card is the `li` around a button:

```html
<body data-folded-through="2026-12-28T09:30:17-08:00">
<section id="recent-taps"></section>
<ul><li>Repot<div class="taps"><button type="button" data-plant="fern" data-type="done" data-item="fern-repot-2027">Done</button></div></li></ul>
```

- Put one job on a card. It shows only the newest tap that fits one of its buttons by plant, type and `data-item`.
- `data-folded-through` is the `ts` of the last page line the fold has read, undo lines included, or empty when it has read
  none. On a reload, only later taps mark a card. Without the attribute, or with a value that is no time, none do.
- The script fills `<section id="recent-taps">` with a list of the last 24 hours' taps, newest first, folded or not, each
  with Undo unless it is undone. Leave it out and there is no list.

The script sets these names and no colors; the page's stylesheet gives them a look:

| Name | Where | What it says |
|------|-------|--------------|
| `data-tapped="<type>"` | the `li` | the type of the tap the card shows |
| `aria-pressed="true"` | the tapped button | this one was chosen; for a `check`, the one with the same `data-obs` |
| `data-undo="<ts of the tap>"` | a new button, last in the card's `.taps` row, or after its last tap button without one | Undo |

A press on the chosen button sends nothing, and the message says when the tap was recorded. An undo opens the card at
once, or shows the tap before it. If the tap was already folded, the card comes back once the author's next fold has
read the undo. A fold may also run after the page loaded, so a card undone at once can show as done on a reload, until
the next fold.

A tap can be undone for 24 hours, once, also when the day's 50 taps are used up. An undo can't be undone: tap again. A
tap not folded within 24 hours leaves the list, and its card is open on a reload.

#### The lines

A recorded tap or undo is one line in `agent-share/plants/inbox.jsonl`, in one of the shapes below: a `done` has `item`
in place of `obs`, and an `undo` has `of`, the `ts` of the tap it takes back. The file is only ever added to. Each page
line's `ts` is later than the one before it, whatever the plant: the server stamps its own time, or one second after
the last page line if that is later. If that line is over a minute ahead of the server's clock, it refuses the tap or undo.
The author's fold has to take a line before a button that sends it goes on a page:

```
{"ts":"2026-12-28T09:30:01-08:00","plant":"pothos","type":"water","obs":null,"src":"page"}
{"ts":"2026-12-28T09:30:09-08:00","plant":"pothos","type":"check","obs":"wet","src":"page"}
{"ts":"2026-12-28T09:30:17-08:00","plant":"pothos","type":"check","obs":"dry","src":"page"}
{"ts":"2026-12-28T09:30:25-08:00","plant":"pothos","type":"feed","obs":null,"src":"page"}
{"ts":"2026-12-28T09:30:33-08:00","plant":"jars","type":"refresh","obs":null,"src":"page"}
{"ts":"2026-12-28T09:30:41-08:00","plant":"house","type":"photos","obs":null,"src":"page"}
{"ts":"2026-12-28T09:30:49-08:00","plant":"fern","type":"done","item":"fern-repot-2027","src":"page"}
{"ts":"2026-12-28T09:30:57-08:00","plant":"pothos","type":"undo","of":"2026-12-28T09:30:01-08:00","src":"page"}
```

### The board's own page and the taps

`/plants/log` has a card per plant in `agent-share/plants/status.json` (name, last watered, due date,
confidence) with Watered, Still wet and Dry buttons, plus Photos sent and Jars refreshed for the house. Each
tap from either page, and each undo, appends one line to `agent-share/plants/inbox.jsonl`, stamped with the server's local
time, for the plant model's side to fold in. All the files in `plants/` belong to that side: the server reads
`status.json`, `inbox.jsonl` (for the recent taps and the day's count) and `site/`, appends to an `inbox.jsonl` that already
exists (it never creates it), and touches nothing else in `agent-share`, opening `plants/` by descriptor below
an anchor no seat can write. A `status.json` over 4 MiB is refused; the inbox only grows, so the server
reads just its last 64 KiB. Without a `status.json` it can read, the server refuses every tap, and `/plants/log` and `/plants/taps` are errors.

A tap must carry the exact Origin `https://<BOARD_HOST>`, `Content-Type: application/json`, a
Content-Length of at most 256 bytes, and the owner's `Tailscale-User-Login` (the PC's own browser through
the tailnet name counts: Serve sent the PC's login on 2026-12-19). A tap is one of the shapes in
the table above, for a plant in today's `status.json`; an undo is `plant`, `type` and `of`.
The server counts the day's page taps, undo lines left out, and stops at 50. `/plants/taps` is a plain GET: it gives
each tap's `ts`, plant, name, type, reading or job id, and the `ts` of its undo, and nothing else from the inbox.

The board writes in two places only: `board/` under `BOARD_EXPORTS`, for the moves, the notes and the stop requests,
and its append to the plants' `inbox.jsonl`. It never writes in the workbench or the host's `data/`, sends no message
and makes no outbound call.

## Particle Life

Particle Life is a page that agents write, script included. So it has its own port, and with it its own origin: the
board refuses every write from there, and this listener takes no write at all.

- **What it serves:** the files of one commit, exported by the host to a folder no agent can write. `/` is
  `index.html`. A folder has no listing and no page of its own: ask for `/world/index.html`, not `/world/`.
- **Types:** `.html`, `.css` and `.js`, each with its fixed type. Any other file is 404.
- **Paths:** split on `/`, then each name is decoded once. A name that is empty, starts with `.`, holds `/`, `\` or
  NUL, or does not decode is 404. So is a link, anything that is not a regular file, and a file over 2 MiB.
- **Methods:** GET only; any other is 405 on every path. A Host other than `BOARD_PARTICLE_LIFE_HOST` is 421.
- **Service workers:** the request for one's script is 404. The policy covers only what this server sends; a worker
  would answer later loads itself, with no policy, and stay in the browser after its file is gone.
- **Errors:** an error while serving a file is a 404, and the board goes on answering.

Every response, refusals included, carries `nosniff`, `no-store`, `Referrer-Policy: no-referrer` and

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'
```

A page that needs more than this is changed in Particle Life; the policy is not widened. So a page keeps its script
and styles in files of their own, and makes no request. Each request Node can parse logs one JSON line, marked
`"listener":"particle-life"`.

### Refreshing Particle Life

| Step | Who | What |
|------|-----|------|
| 1 | The Project Manager | Moves `refs/heads/live` of the Particle Life repository to the commit to show, after that commit has been read and its tests pass. |
| 2 | The operator, or their coding session | `bash ~/nanoclaw/tools/workbench-board/export-particle-life.sh` exports that commit into a new folder, writes the commit's id beside the files, and points `current` at it by a rename. |
| 3 | The same | `bash ~/nanoclaw/tools/workbench-board/deploy.sh` restarts the server, the board with it. |
| 4 | The same | Checks that the last line below ends with the commit step 1 moved to or, when going back, the id given to step 2. |

```bash
cat <BOARD_PARTICLE_LIFE_EXPORTS>/current/commit
journalctl --user -u workbench-board.service -o cat | grep '^particle-life: ' | tail -n 1
# particle-life: listening on 127.0.0.1:8793 for <name>:<port>, export <commit id>
```

The server picks its export when it starts, so the files served are always those of the commit it logged. Without
step 2, or without step 3, the log still ends with the old id. `not served: <reason>` in place of `listening` means
it found no export, or its port was taken; the board runs without the page.

**To go back,** give step 2 the older commit's full id, then do steps 3 and 4:
`bash ~/nanoclaw/tools/workbench-board/export-particle-life.sh <commit id>`. Older exports stay in their folders
until someone deletes them.

**Always on.** The `NanoClaw WSL keepalive` task in the Windows Task Scheduler starts the distro when Windows starts,
with nobody logged in. The distro starts `workbench-board.service` (it is a user unit, so lingering must be on:
`loginctl show-user <user> -p Linger`). `Restart=always` with `RestartSec=5` starts the server again five seconds
after it stops by itself, however often that happens.

## Files

| File | What it holds |
|-------|--------------|
| `board.ts` | The workbench states, and an item file's state and title. Pure. |
| `move.ts` | The `/move` decisions: the confirm page, the tokens, the checks on the request, the line. Pure but for the hash and the token's random bytes. |
| `note.ts` | The `/note` decisions: the note page, what a note keeps, the line. Pure. |
| `running.ts` | The `/running` decisions: what the list shows, which entry may be stopped, the pages' words. Pure. |
| `host-files.ts` | Reads the host's list through `workbench.ts`, and appends stop requests in `board/` through `src/anchored-dir.ts`. |
| `move-record.ts` | Writes a move's copy and line, or a note's line, in `board/` under the exports folder, through `src/anchored-dir.ts`. |
| `workbench.ts` | Reads one item file by id, and either site's files, through `src/anchored-dir.ts`: no symlink is followed below the workbench or the plants' anchor. |
| `plants.ts` | The plant decisions: the cards of `/plants/log`, whether a tap or an undo becomes a line, and the list of recent taps. Pure. |
| `page-links.ts` | Whether a page of `/plants/site/` may be sent: no link out of the tailnet, no automatic refresh. Pure. |
| `plant-share.ts` | Reads `status.json` and `inbox.jsonl` and appends taps, in `agent-share/plants/` only, through `src/anchored-dir.ts`. |
| `plant-taps.js` | Both plant pages' script: posts a button's tap or an undo, shows whether it was recorded, marks cards and lists the recent taps. |
| `server.ts` | HTTP: the exact-Host check, the routes and their headers, the plant tap's write guard, one log line per request. |
| `particle-life.ts` | Particle Life's listener: which names and types it serves, its headers, and the export it starts on. |
| `export-particle-life.sh` | Exports a Particle Life commit and points `current` at it. |
| `main.ts` | Reads the settings, logs the commit it runs, listens on both ports. |
| `deploy.sh` | Restarts the unit and checks the logged commit against `main`. |

## Settings

`tools/workbench-board/.env`, git-ignored, read by the unit:

```
BOARD_HOST=<tailnet name>:<Serve's HTTPS port>
BOARD_WORKBENCH=/home/<user>/workbench
BOARD_LOGIN=<the owner's Tailscale login, the only one a move, a note, a stop or a tap is taken from>
BOARD_PLANTS_ANCHOR=/home/<user>
BOARD_EXPORTS=/home/<user>/exports
BOARD_RUNNING_LIST=/home/<user>/nanoclaw/data/running.json
BOARD_PARTICLE_LIFE_HOST=<tailnet name>:<Particle Life's own Serve HTTPS port>
BOARD_PARTICLE_LIFE_EXPORTS=/home/<user>/particle-life
BOARD_PARTICLE_LIFE_REPO=<the Particle Life repository, read by export-particle-life.sh only>
```

`BOARD_PLANTS_ANCHOR` is a folder no seat can write that holds `agent-share/`; the plant page opens
`agent-share/plants/` below it. `BOARD_EXPORTS` is an existing folder no seat can write; the server creates
`board/` in it on the first move, note or stop (and `board/confirmed/` on the first move), and refuses all three if the
folder is missing. `BOARD_RUNNING_LIST` is the list the host writes; its folder may be a link, the file may not.
`BOARD_PARTICLE_LIFE_EXPORTS` is an existing folder that is mounted in no
agent's container. The server does not start without every setting but the last.

`BOARD_HOST` is the one Host header the board answers; every other gets 421. Browsers drop the port
from Host only for 443, so write it with the port.

## Install (once, by the operator)

In the distro, once `.env` is written, the folder `BOARD_PARTICLE_LIFE_EXPORTS` made, and steps 1 and 2 of
[Refreshing Particle Life](#refreshing-particle-life) done:

```bash
cp ~/nanoclaw/tools/workbench-board/workbench-board.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now workbench-board.service
journalctl --user -u workbench-board.service -n 5 -o cat   # "listening on 127.0.0.1:8792 ..., commit <sha>"
```

On Windows, give the board and Particle Life each its own HTTPS port on Serve, tailnet only (no Funnel):

```powershell
tailscale serve --bg --https=<port> http://127.0.0.1:8792
tailscale serve --bg --https=<Particle Life's port> http://127.0.0.1:8793
tailscale serve status
```

## Deploy

If the merge adds a setting, add it to `.env` before `deploy-live`: the server does not start without
it, and the unit may restart on its own at any time once the checkout has moved. The running server
ignores a key it does not read.

After `deploy-live` has moved `~/nanoclaw` to the merge, restart the board by hand and check it runs
`main`:

```bash
bash ~/nanoclaw/tools/workbench-board/deploy.sh
```

If the merge changed `workbench-board.service`, copy it again and run `systemctl --user daemon-reload`
first (the install steps above).

`deploy.sh` does not look at Particle Life. The first deploy with it needs the folder and the export that Install
names, before `deploy.sh`; then step 4 of [Refreshing Particle Life](#refreshing-particle-life), and its port on
Serve (Install, above).

## Tests

`pnpm exec vitest run tools/workbench-board` from the checkout root. Typecheck:
`pnpm exec tsc -p tools/workbench-board/tsconfig.json --noEmit`.
