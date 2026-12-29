#!/usr/bin/env bash
# Export one Particle Life commit into a new folder and point `current` at it.
# The server serves it from its next start (README.md, "Particle Life").
#
#   bash tools/workbench-board/export-particle-life.sh               the commit `live` names
#   bash tools/workbench-board/export-particle-life.sh <commit id>   that commit, in full, to go back to it
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/.env"
exports="$BOARD_PARTICLE_LIFE_EXPORTS"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# Agents write that repository, so it is fetched from as a remote: git then runs none of its hooks or
# configured commands. fsckObjects refuses a tree that holds a `.git` or a `..`.
git init -q --bare "$scratch"
git -C "$scratch" -c fetch.fsckObjects=true fetch -q --no-tags "file://$BOARD_PARTICLE_LIFE_REPO" "${1:-live}"
commit="$(git -C "$scratch" rev-parse --verify 'FETCH_HEAD^{commit}')"

new="$exports/$(date -u +%Y%m%dT%H%M%SZ)-${commit:0:8}"
mkdir "$new" "$new/files"
git -C "$scratch" archive "$commit" | tar -x -C "$new/files"
echo "$commit" >"$new/commit"
# A rename, so `current` always names a whole export.
ln -s "$new" "$new/current"
mv -T "$new/current" "$exports/current"
echo "export-particle-life.sh: current is $commit; restart the board to serve it"
