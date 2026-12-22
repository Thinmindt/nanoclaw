#!/usr/bin/env bash
# The dev-copy check's driver (docs/dev-copy.md). Run by .github/workflows/dev-copy.yml on a
# throwaway GitHub machine, from the check's own commit, never from the commit under test.
#
#   driver.sh <commit> [<broken-patch>]
#
# In an empty working folder: clones the commit into ./under-test, applies the named patch
# from broken/ if one is given, installs NanoClaw step by step behind its own OneCLI gateway
# and a stub model, and checks that test agents answer. Each step has a time limit. The first
# failure prints "VERDICT: fail at <step>: <reason>", the last lines of that step's output and
# of the host log, and exits 1; success prints "VERDICT: pass". The line is also in ./verdict.
set -Eeuo pipefail

here=$(cd "$(dirname "$0")" && pwd)
commit=$1
patch=${2:-}
work=$PWD
src=$work/under-test
logs=$work/logs
mkdir -p "$logs"
stub_port=8089
key="devcopy-$(openssl rand -hex 16)"
current=none
trap 'fail "$BASH_COMMAND exited $?"' ERR

verdict() { echo "VERDICT: $1" | tee "$work/verdict"; }

# fail <reason>: the verdict, then whatever of the evidence exists; nothing in here can fail again.
fail() {
  trap - ERR
  set +e
  echo "::endgroup::"
  verdict "fail at $current: $1"
  for f in "$logs/$current.log" "$src/logs/nanoclaw.error.log" "$src/logs/nanoclaw.log"; do
    echo "--- last lines of $f"
    tail -n 40 "$f"
  done
  echo "--- the stub model's last requests"
  jq -c --arg key "Bearer $key" '.authorization |= (if . == $key then "the gateway key" else . end)' \
    "$logs/stub-requests.jsonl" | tail -n 6
  echo "--- containers"
  timeout 30 docker ps -a --format '{{.Names}} {{.Status}}'
  for c in $(timeout 30 docker ps -aq --filter name=-sess-); do
    echo "--- last lines of agent container $c"
    timeout 30 docker logs --tail 40 "$c" 2>&1
  done
  exit 1
}

# run <step> <limit-seconds> <command...>: the command, with no input to answer. A command
# stopped at its limit exits 124, or 137 if it ignored the stop and was killed 10s later.
run() {
  current=$1
  local limit=$2
  shift 2
  local status=0
  echo "::group::$current"
  timeout -k 10 "$limit" "$@" </dev/null >"$logs/$current.log" 2>&1 || status=$?
  cat "$logs/$current.log"
  echo "::endgroup::"
  if [ "$status" != 0 ]; then fail "$* exited $status"; fi
}

# wait_for <limit-seconds> <what failed> <command...>: polls the command until it succeeds.
wait_for() {
  local limit=$1 what=$2
  local end=$((SECONDS + limit))
  shift 2
  until "$@"; do
    if [ "$SECONDS" -ge "$end" ]; then fail "$what within ${limit}s"; fi
    sleep 2
  done
}

setup=(pnpm exec tsx setup/index.ts --step)
ncl() { timeout 30 pnpm exec tsx src/cli/client.ts "$@" </dev/null; }
q() { timeout 30 pnpm exec tsx scripts/q.ts data/v2.db "$1" </dev/null; }
said() { grep -qx "$1" "$work/inbox"; }
say() { echo "$1" >>"$work/outbox"; }

current=clone
git init -q "$src"
timeout 60 git -C "$src" fetch -q --depth 1 "https://github.com/$GITHUB_REPOSITORY" "$commit"
git -C "$src" checkout -q FETCH_HEAD
echo "Commit under test: $(git -C "$src" rev-parse HEAD)${patch:+, with broken/$patch.patch}"
if [ -n "$patch" ]; then git -C "$src" apply "$here/broken/$patch.patch"; fi
cd "$src"

# Each limit leaves room for a slow machine: a minute or more where the first runs took
# seconds, several where they took one. With every other limit in this file they come to 34.5
# minutes, plus 30s for each agent container the failure report reads: inside the job's 40, so
# a step's own limit fires first.
run install 180 pnpm install --frozen-lockfile
run build 120 pnpm run build
run setup-environment 60 "${setup[@]}" environment
run setup-container 300 "${setup[@]}" container
run setup-gateway 240 "${setup[@]}" gateway onecli
node "$here/stub-model.mjs" "$stub_port" "$logs/stub-requests.jsonl" &
export NANOCLAW_ANTHROPIC_BASE_URL="http://host.docker.internal:$stub_port" NANOCLAW_ANTHROPIC_AUTH_TOKEN="$key"
run setup-gateway-auth 60 "${setup[@]}" gateway-auth claude
unset NANOCLAW_ANTHROPIC_BASE_URL NANOCLAW_ANTHROPIC_AUTH_TOKEN
run setup-mounts 60 "${setup[@]}" mounts --empty
run start 60 "${setup[@]}" service
wait_for 60 "the host opened no CLI socket" test -S data/cli.sock

run agents 60 "${setup[@]}" cli-agent --display-name "Dev Copy Operator" --agent-name Alpha --folder dev-copy-alpha
ncl groups create --folder dev-copy-beta --name Beta
alpha=$(q "SELECT id FROM agent_groups WHERE folder = 'dev-copy-alpha'")
beta=$(q "SELECT id FROM agent_groups WHERE folder = 'dev-copy-beta'")
cp "$here/persona.md" groups/dev-copy-alpha/instructions.prepend.md
cp "$here/persona.md" groups/dev-copy-beta/instructions.prepend.md
ncl destinations add --agent-group-id "$alpha" --local-name beta --target-type agent --target-id "$beta"
ncl destinations add --agent-group-id "$beta" --local-name alpha --target-type agent --target-id "$alpha"
terminal=$(q "SELECT local_name FROM agent_destinations WHERE agent_group_id = '$alpha' AND target_type = 'channel'")

touch "$work/outbox" "$work/inbox"
node "$here/cli-client.mjs" data/cli.sock "$work/outbox" "$work/inbox" &
n=$(openssl rand -hex 4)

current=answer
say "dev-copy ping $n"
wait_for 120 "no answer to a message on the terminal channel" said "dev-copy pong $n"
keys=$(jq -r 'select(.path | startswith("/v1/messages")) | .authorization' "$logs/stub-requests.jsonl" | sort -u)
[ "$keys" = "Bearer $key" ] || fail "the stub model did not see only the key the gateway holds"
echo "The stub model saw only the gateway's key, on $(grep -c '' "$logs/stub-requests.jsonl") requests."
# grep exits 1 when no file holds the key; 2, an error, may hide one.
found=0
grep -rlF "$key" --exclude-dir=node_modules . || found=$?
[ "$found" = 1 ] || fail "the gateway's key is in the files above, or the install could not be searched (grep exited $found)"

current=agent-to-agent
say "dev-copy ask beta $n"
wait_for 120 "no answer relayed from the second agent" said "dev-copy relayed $n"

current=task
due=$(date -u -d '+15 seconds' +%Y-%m-%dT%H:%M:%SZ)
ncl tasks create --group "$alpha" --name dev-copy --prompt "dev-copy task $n to=$terminal" --process-after "$due"
wait_for 120 "the one-shot task did not report" said "dev-copy task fired $n"

current=gateway-off
timeout 30 docker stop onecli >/dev/null
before=$(grep -c '' "$logs/stub-requests.jsonl")
say "dev-copy ping off$n"
sleep 60
if said "dev-copy pong off$n"; then fail "an answer came with the gateway stopped"; fi
# The stub logs every request, readable or not: one it could not answer still counts.
[ "$(grep -c '' "$logs/stub-requests.jsonl")" = "$before" ] || fail "the stub model was reached with the gateway stopped"
echo "With the gateway stopped, no answer in 60s and no request reached the stub model."

verdict pass
