#!/usr/bin/env bash
# Restart the board after a deploy and check that it runs main's commit.
#
#   bash tools/workbench-board/deploy.sh
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
unit=workbench-board.service
want="$(git -C "$repo" rev-parse main)"
since="$(date '+%Y-%m-%d %H:%M:%S')"

systemctl --user restart "$unit"
# The server logs "commit <sha>" once it listens, about a second after the restart.
sleep 5
got="$(journalctl --user -u "$unit" --since "$since" -o cat | sed -n 's/.*, commit \([0-9a-f]\{40\}\)$/\1/p' | tail -n 1)"

if [ "$got" != "$want" ]; then
  echo "deploy.sh: $unit runs ${got:-no logged commit}, main is $want" >&2
  exit 1
fi
echo "deploy.sh: $unit runs main, $want"
