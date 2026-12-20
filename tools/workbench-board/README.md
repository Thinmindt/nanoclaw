# Workbench board

A read-only board of the Project Manager's workbench, for the owner's phone and desk, at `/`:
six columns (Ideas; Waiting on the owner; Building; In review; Waiting on the owner's hands; Done) with
a card per item, and a "Doesn't fit" strip above them for any item the grid in `board.ts` does not
place, and any item file or project folder that fails to read (a folder's name ends in `/`). A parent
item has no card: its title and "n of m done" sit on each child's card.

It reads `projects/*/items/*.md` under the workbench on every request and never writes there. Below the
workbench root it never follows a symlink: a linked project or item file, or anything that is not a real folder or file, is
skipped and not shown; a project whose `items` is a link or a file fails to read. It
listens on `127.0.0.1:8792` only and is reached through Tailscale Serve on Windows, tailnet only.

The same server has the plant page at `/plants`: a card per plant in `agent-share/plants/status.json`
(name, last watered, due date, confidence) with Watered, Still wet and Dry buttons, plus Photos sent and
Jars refreshed for the house. Each tap appends one line to `agent-share/plants/inbox.jsonl`, stamped with
the server's local time, for the plant model's side to fold in. Both files belong to that side: the
server reads `status.json` and `inbox.jsonl` (to count the day's taps), appends to an `inbox.jsonl` that
already exists (it never creates it), and touches nothing else in `agent-share`, opening `plants/` by
descriptor below an anchor no seat can write. A `status.json` over 4 MiB is refused; the inbox only
grows, so a tap reads just its last 64 KiB.

A tap is the server's one write. Every POST must carry the exact Origin `https://<BOARD_HOST>`,
`Content-Type: application/json`, a Content-Length of at most 256 bytes, and the owner's
`Tailscale-User-Login`. Serve replaces that header with the sender's tailnet login, so through Serve
only a device signed in as the owner can tap; that includes the PC's own browser through the tailnet
name (Serve sent the PC's login on 2026-12-19). A program that connects to `127.0.0.1:8792` directly can
send any header: the loopback bind and the seats' network keep it out, not the login. A tap is one of the
shapes the plant model's fold takes, for a plant in today's `status.json` (each card's three buttons are
three of them). The server counts the day's page taps in the inbox's last 64 KiB and stops at 50.

| File | What it holds |
|------|---------------|
| `board.ts` | The decisions: parsing an item, the grid of kind by state, the Done window, the page. Pure. |
| `workbench.ts` | Reads the item files through `src/anchored-dir.ts`: no symlink is followed below the workbench root. |
| `plants.ts` | The plant page's decisions: its cards, and whether a tap becomes a line. Pure. |
| `plant-share.ts` | Reads `status.json` and `inbox.jsonl` and appends taps, in `agent-share/plants/` only, through `src/anchored-dir.ts`. |
| `plant-taps.js` | The page's script: posts a button's tap and shows whether it was recorded. |
| `server.ts` | HTTP: the exact-Host check, the routes, the write guard, the security headers, one log line per request. |
| `main.ts` | Reads the settings, logs the commit it runs, listens. |
| `deploy.sh` | Restarts the unit and checks the logged commit against `main`. |

## Settings

`tools/workbench-board/.env`, git-ignored, read by the unit:

```
BOARD_HOST=<tailnet name>:<Serve's HTTPS port>
BOARD_WORKBENCH=/home/<user>/workbench
BOARD_OWNER=<the owner's first name, for the two "Waiting on" columns>
BOARD_LOGIN=<the owner's Tailscale login, the only one a tap is taken from>
BOARD_PLANTS_ANCHOR=/home/<user>
```

`BOARD_PLANTS_ANCHOR` is a folder no seat can write that holds `agent-share/`; the plant page opens
`agent-share/plants/` below it. The server does not start without every setting.

`BOARD_HOST` is the one Host header the server answers; every other gets 421. Browsers drop the port
from Host only for 443, so write it with the port.

## Install (once, by the operator)

In the distro:

```bash
cp ~/nanoclaw/tools/workbench-board/workbench-board.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now workbench-board.service
journalctl --user -u workbench-board.service -n 5 -o cat   # "listening on 127.0.0.1:8792 ..., commit <sha>"
```

On Windows, give the board its own HTTPS port on Serve, tailnet only (no Funnel):

```powershell
tailscale serve --bg --https=<port> http://127.0.0.1:8792
tailscale serve status
```

## Deploy

After `deploy-live` has moved `~/nanoclaw` to the merge, restart the board by hand and check it runs
`main`:

```bash
bash ~/nanoclaw/tools/workbench-board/deploy.sh
```

## Tests

`pnpm exec vitest run tools/workbench-board` from the checkout root. Typecheck:
`pnpm exec tsc -p tools/workbench-board/tsconfig.json --noEmit`.
