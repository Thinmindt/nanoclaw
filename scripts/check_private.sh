#!/bin/bash
# Fail if a private term appears in a file git tracks or would add, or in the author, committer
# or message of a commit no remote has yet.
# The terms are each line of .private-terms (gitignored; # starts a comment) and whatever
# scripts/private_terms.sh prints, if the project has one. Gitignored files do not follow into a
# linked worktree, so there the main checkout's terms join the worktree's own, and with no list in
# either the check fails. A main checkout or a fresh clone with no list, as on CI, passes.
set -euo pipefail
cd "$(dirname "$0")/.."

fail() {
    echo "private terms: $*" >&2
    exit 1
}

dirs=$(git rev-parse --path-format=absolute --git-dir --git-common-dir) || fail "git rev-parse failed"
common=${dirs#*$'\n'}
# In a git hook GIT_DIR names the worktree wherever git runs, so the main checkout is asked for by
# its own git folder.
main=.
checkouts=(.)
if [ "${dirs%$'\n'*}" != "$common" ]; then
    main=$(git -C "$common/.." --git-dir="$common" rev-parse --show-toplevel) ||
        fail "this worktree has no main checkout to read a list from; $common is bare"
    if [ -f scripts/private_terms.sh ] && [ ! -f "$main/scripts/private_terms.sh" ]; then
        fail "the main checkout, $main, has no scripts/private_terms.sh and this worktree does"
    fi
    checkouts+=("$main")
fi

# Each source ends with a newline of its own, so the next one's first term starts a line.
print_terms() {
    if [ -e "$1/.private-terms" ]; then
        sed '/^[[:space:]]*#/d' "$1/.private-terms" || fail "cannot read $1/.private-terms"
        echo
    fi
    if [ -f "$1/scripts/private_terms.sh" ]; then
        (cd "$1" && bash scripts/private_terms.sh) || fail "$1/scripts/private_terms.sh failed"
        echo
    fi
}
terms=$(mktemp)
commits=$(mktemp)
errors=$(mktemp)
trap 'rm -f "$terms" "$commits" "$errors"' EXIT
for checkout in "${checkouts[@]}"; do print_terms "$checkout"; done |
    sed 's/^[[:space:]]*//; s/[[:space:]]*$//; /^$/d' >"$terms"

if [ ! -s "$terms" ]; then
    if [ -e "$main/.private-terms" ]; then
        echo "private terms: the list is empty, nothing to search for"
        exit 0
    fi
    if [ "$main" != . ]; then
        fail "no list in this worktree or in the main checkout, $main;" \
            "the owner puts a .private-terms file there, an empty one if they have nothing to list"
    fi
    echo "private terms: none configured, skipped"
    exit 0
fi

# Both greps exit 1 for no match and higher when they fail. git grep also exits 1 when it could not
# read a file, and only its stderr says so. A pager's errors would land there too, so it has none.
found=0
searched=0
GIT_PAGER='cat' git grep --untracked -I -n -i -w -F -f "$terms" -- . 2>"$errors" || searched=$?
if [ "$searched" -gt 1 ] || [ -s "$errors" ]; then
    cat "$errors" >&2
    fail "git grep failed"
fi
if [ "$searched" -eq 0 ]; then found=1; fi
# A branch with no commits yet: HEAD names it and it does not resolve. On a damaged branch
# symbolic-ref fails too, and git log then says what is wrong.
if git symbolic-ref -q HEAD >/dev/null && ! git rev-parse -q --verify HEAD >/dev/null; then
    clear="no match in tracked files, and no commits yet"
else
    git log HEAD --not --remotes --format='%h %an <%ae> committed by %cn <%ce>%n%B' >"$commits" ||
        fail "git log failed"
    clear="none in tracked files or unpushed commits"
fi
searched=0
grep -i -w -F -f "$terms" "$commits" || searched=$?
if [ "$searched" -gt 1 ]; then fail "grep failed on the unpushed commits"; fi
if [ "$searched" -eq 0 ]; then
    echo "(in an unpushed commit; see git log HEAD --not --remotes)"
    found=1
fi
if [ "$found" -eq 1 ]; then
    echo "private terms found above; move them to a gitignored file" >&2
    exit 1
fi
echo "private terms: $clear"
