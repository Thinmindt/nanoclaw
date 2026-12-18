# Workbench board

A read-only board of the Project Manager's workbench, for the owner's phone and desk. One page at `/`:
six columns (Ideas; Waiting on the owner; Building; In review; Waiting on the owner's hands; Done) with
a card per item, and a "Doesn't fit" strip above them for any item the grid in `board.ts` does not
place, and any item file or project folder that fails to read (a folder's name ends in `/`). A parent
item has no card: its title and "n of m done" sit on each child's card.

It reads `projects/*/items/*.md` under the workbench on every request and never writes there. Below the
workbench root it never follows a symlink: a linked project or item file, or anything that is not a real folder or file, is
skipped and not shown; a project whose `items` is a link or a file fails to read. It
listens on `127.0.0.1:8792` only and is reached through Tailscale Serve on Windows, tailnet only.

| File | What it holds |
|------|---------------|
| `board.ts` | The decisions: parsing an item, the grid of kind by state, the Done window, the page. Pure. |
| `workbench.ts` | Reads the item files through `src/anchored-dir.ts`: no symlink is followed below the workbench root. |
| `server.ts` | HTTP: the exact-Host check, the two routes, the security headers, one log line per request. |
| `main.ts` | Reads the settings, logs the commit it runs, listens. |
| `deploy.sh` | Restarts the unit and checks the logged commit against `main`. |

## Settings

`tools/workbench-board/.env`, git-ignored, read by the unit:

```
BOARD_HOST=<tailnet name>:<Serve's HTTPS port>
BOARD_WORKBENCH=/home/<user>/workbench
BOARD_OWNER=<the owner's first name, for the two "Waiting on" columns>
```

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
