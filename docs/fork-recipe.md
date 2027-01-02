# Fork recipe

This page belongs to this fork; upstream has no copy. It lists every change this fork makes to upstream
NanoClaw and what carries each one: a skill, the pull requests that made it, or both. Each change has one
check that runs on a checkout, without the live install.

Written at fork `main` `407f8f8b` (2026-12-06), against upstream `7189cc58`, the upstream commit that
`main` last merged (`git merge-base origin/main upstream/main`). CI is red when a
fork-only skill has no row in its table ([the skill check](#the-skill-check)). Nothing else keeps this file
current after that commit: a fork change merged later is "after the recipe" until someone adds it here.

What this page is not:

- **Not runnable.** Upstream's model makes a fork's recipe a skill that lists the fork's skills in apply
  order (`docs/skills-model.md:22-26`). Most changes outside skill folders below have no skill yet, so a
  skill could not rebuild them. This page is the list, not the rebuild.
- **Not a replacement for `/update-nanoclaw`.** How upstream reaches this fork is
  [fork-upstream-updates.md](fork-upstream-updates.md).
- **Not where device state lives.** Gateway rules, `.env` and `data/` are in the install's device
  backup, not in the repository.

## What "fork-only" means

```bash
git diff --name-status 7189cc58 407f8f8b
```

523 paths: 342 added, 180 modified, 1 deleted. Every one falls under a skill folder or an entry below:
run on the commit that adds this page, the block under "Checking a tree" prints nothing.

#70 and #71 are the upstream pulls. They re-resolved many of the files below, and are named only where
they carry a change of their own.

Taken by upstream since the fork made them, so no longer fork-only: `patch-discord-approval-buttons`
(#8), since upstream's `src/channels/chat-sdk-bridge.ts` now splits a Discord button's custom_id itself
(the skill folder was removed in #71); `ncl groups config add-mount --rw` (#37) and add-mount replacing
an existing row (#38), which upstream carries in `src/cli/resources/groups.ts` (their
fork tests stay, under "`ncl groups delete`").

## The skill check

Every change this fork makes ships as a skill ([skills-model.md](skills-model.md)). CI's `skill-carried` job
runs `scripts/skill-carried.ts`, which compares the branch with the upstream commit it last merged and is red
for a change that no skill carries. A path is carried when a skill holds the change itself:

- **A new file:** a skill's folder holds a file with the same name and the same bytes. For a new file inside
  one of upstream's skill folders, that has to be a fork-only skill.
- **An edited, deleted or mode-changed upstream file:** a skill holds the change as a patch,
  `.claude/skills/<skill>/edits/<name>.patch`, made with `git diff`. The check takes the patches back out with
  `git apply -R -C0`, from the last row of the next table up, and within a skill by file name, last first. What
  still differs from upstream is not carried. The patch belongs in a fork-only skill: in one of upstream's it
  would itself be a change no skill carries.

The skill's steps copy that file or apply that patch, and its `REMOVE.md` takes it back out. Make each patch on
the file as the skills above it in the table leave it: a patch that only deletes lines, made with a later skill's
lines beside them, puts them back in the wrong place, which is red.

A name in a `SKILL.md` or a row on this page proves nothing. These need no skill: `.github/**`, `docs/**`, the
root `README.md`, `CONTRIBUTING.md` and `CLAUDE.md`, `pnpm-lock.yaml`, and a changed version in `package.json`
or `container/cli-tools.json`.

A skill folder that upstream does not have needs a `## Steps` heading in its `SKILL.md`, a `REMOVE.md`, and a
row in the next table. This fork asks that of an instruction-only skill too, where
[skill-guidelines.md](skill-guidelines.md) asks for no `REMOVE.md`.

**The list.** `.github/skill-debt.txt` holds the changes that had no skill when the check was added, one path
a line with its count of uncarried lines (JSON keys for the two package files, bytes for a binary file). It only
shrinks:

| Red | What to do |
|-----|------------|
| No skill carries a path | Put the change in a skill. To list it instead, the owner says yes first. |
| A listed path has more uncarried lines | The same. |
| A listed path has fewer, or none | Remake the list. |
| A patch does not reverse | Make the patch again, and only then remake the list: until it reverses, its lines count as uncarried. |

To run it, and to remake the list, on what is committed (`--write` also keeps the comments and yes lines of the
list in the working tree):

```bash
git fetch upstream main
pnpm exec tsx scripts/skill-carried.ts
pnpm exec tsx scripts/skill-carried.ts --write
```

A new path or a higher count also needs a line in the list with the owner's yes and its date, which only the
owner gives: `yes <date> <path> <count> <why>`. It counts in the pull request that adds it.

**An upstream update** moves many counts at once. On a branch that brings in a newer upstream commit:

1. Run the check. A patch that does not reverse is out of date. So may be any other patch whose file the update
   changed: it can still reverse.
2. Take each of those out when upstream now has its whole change, or when nothing of the change is left to carry.
   Otherwise make it again.
3. Remake the list and run the check. It prints every path that moved, and one line,
   `yes <date> upstream <full commit>`, covers them all. Read what it prints before the pull request merges: a
   feature slipped into an update would pass.

**What it cannot see**, so the review has to:

- a second feature in a listed file that adds no lines overall;
- a carried line that moved to another place in its file, since a patch is taken out wherever its lines are;
- a skill that holds the file or the patch, with steps that never apply it.

The "Skill delivery" part of the pull request form, which the same job reads, says which skill to look at.

## Fork-only skills, in apply order

The skill folders on `main` that upstream `7189cc58` does not have. An upstream skill a fork skill
depends on is marked (upstream).

| # | Skill | Depends on |
|---|-------|------------|
| 1 | `check-new-agent` | none |
| 2 | `patch-discord-attachments` | `add-discord` (upstream) |
| 3 | `add-mirror-refresh` | none |
| 4 | `add-tool-denylist` | none |
| 5 | `add-playground` | none |
| 6 | `add-seat-sites` | `add-onecli` (upstream) |
| 7 | `add-calendar-tool` | `add-onecli` (upstream) |
| 8 | `add-github-status` | `add-onecli` (upstream) |
| 9 | `add-config-snapshot` | `add-onecli` (upstream) |
| 10 | `add-project-manager` | `check-new-agent` |
| 11 | `add-scout-gate` | none |
| 12 | `add-architect` | `check-new-agent` |
| 13 | `add-scout` | `add-scout-gate`, `add-architect`, `check-new-agent` |
| 14 | `add-host-list-filter` | none |
| 15 | `add-usage-meter` | none |

Known gap: `add-tool-denylist` step 3 anchors on `additionalDirectories` in
`container/agent-runner/src/providers/claude.ts` (its `SKILL.md:103-104`), which #33 removed, so a fresh
apply misses that anchor.

Check: step 2 of the block under "Checking a tree" prints nothing while this table names exactly the
fork-only skill folders.

## Upstream skills the fork changed

| Skill | Fork change | Pull requests | Check |
|-------|-------------|---------------|-------|
| `add-codex` | Web search, apps, plugins, browser and computer use off; feature switches pinned; re-sign-in in place; login plan claim; steering; smoke test | #23, #25, #27, #28, #29, #34, #36, #54, #71 | `test -e .claude/skills/add-codex/payload/container/agent-runner/src/providers/codex-requirements.toml` |
| `add-discord` | One bot per agent group; approval cards through the asking seat's bot; its `channels` branch carries the boot check's time limit and test | #21, #42, #71 | `grep -qF DISCORD_INSTANCES .claude/skills/add-discord/SKILL.md` |
| `add-onecli` | Temp-file cleanup logs instead of throwing; ChatGPT login refresh notes; admin key sent; provider credential record | #23, #26, #28, #34, #49, #71 | `grep -qF "keeps a good publish when removing the temporary file fails" .claude/skills/add-onecli/payload/src/gateway-providers/onecli-files.test.ts` |
| `add-clidash` | Reads `inbound.db` from the host-only `.inbound` folder | #41 | `grep -qF "'.inbound'" .claude/skills/add-clidash/add/tools/clidash/activity.js` |
| `add-dashboard` | Same move | #41 | `grep -qF "'.inbound'" .claude/skills/add-dashboard/resources/dashboard-pusher.ts` |
| `debug` | Same move; the admin key in gateway probes | #41, #49 | `grep -qF "/mailbox  (read-only)" .claude/skills/debug/SKILL.md` |

## Changes outside skill folders

One row per change. "Carried by" names the skill that installs the files, where one does, and the pull
requests. Every check runs from the checkout root and exits 0 while the change is there. A test file a
change added or edited is under that change's globs. `**/*.test.ts` under "Host test plumbing" also covers
every test file, since #47 edited most of them, so the coverage step cannot see a later fork change that
touches only tests: step 4 of the block lists those commits to read.

| Change | Paths | Carried by | Check |
|--------|-------|------------|-------|
| Discord channel in trunk, one bot per agent group | `src/channels/discord*.ts`, `src/channels/index.ts`, `patches/@chat-adapter__discord@4.41.1.patch`, `setup/verify*.ts`, `setup/channels/slack-auto.test.ts`, `scripts/update-skills.test.ts`, `package.json`, `pnpm-lock.yaml` | `add-discord`; #2, #21, #71 | `grep -qF "import './discord.js';" src/channels/index.ts` |
| OneCLI gateway in trunk | `src/gateway-providers/installed.ts`, `src/gateway-providers/onecli.ts`, `src/gateway-providers/onecli.test.ts`, `src/gateway-providers/onecli-install.test.ts`, `src/gateway-providers/onecli-files*.ts`, `src/gateway-providers/onecli-provider-credentials*.ts`, `container/skills/onecli-gateway/**`, `docs/onecli-upgrades.md`, `package.json` | `add-onecli`; #2, #26, #49, #71 | `grep -qF "import './onecli.js';" src/gateway-providers/installed.ts` |
| Codex agent provider in trunk | `**/codex*`, `src/providers/index.ts`, `src/provider-contracts/index.ts`, `setup/providers/index.ts`, `container/agent-runner/src/providers/index.ts`, `container/agent-runner/src/provider-contracts/index.ts`, `src/gateway-providers/onecli-chatgpt-stub*.ts`, `container/Dockerfile`, `container/cli-tools.json`, `.github/skill-pins/package.json` | `add-codex`; #23, #25, #27, #28, #29, #34, #36, #52, #54, #71 | `grep -qF "import './codex.js';" src/providers/index.ts` |
| Discord attachments sent as a URL are downloaded | `src/channels/attachment-url-download*.ts`, `src/channels/chat-sdk-bridge.ts` | `patch-discord-attachments`; #3 | `grep -qF downloadAttachmentByUrl src/channels/chat-sdk-bridge.ts` |
| `ncl calendar create-event` | `src/calendar-tool*.ts`, `src/cli/resources/calendar*.ts`, `src/cli/resources/index.ts` | `add-calendar-tool`; #4 | `grep -qF "import './calendar.js';" src/cli/resources/index.ts` |
| `ncl github` status verbs | `src/github-status*.ts`, `src/cli/resources/github*.ts`, `src/cli/resources/index.ts` | `add-github-status`; #18, #39 | `grep -qF "import './github.js';" src/cli/resources/index.ts` |
| `ncl playground-run` | `container/playground/**`, `src/playground-*.ts`, `src/cli/resources/playground*.ts`, `src/cli/resources/index.ts`, `.github/skill-pins/not-covered.json` | `add-playground`; #15, #69 | `grep -qF "import './playground.js';" src/cli/resources/index.ts` |
| Built-in tools switched off per group | `src/modules/tool-denylist/**`, `src/container-config.ts`, `container/agent-runner/src/config.ts`, `container/agent-runner/src/index.ts`, `container/agent-runner/src/providers/claude.ts`, `container/agent-runner/src/providers/types.ts`, `container/agent-runner/src/providers/claude.disallowed-tools.test.ts` | `add-tool-denylist`; #15 | `grep -qF toolDenylistFor src/container-config.ts` |
| Scout gate and `ncl seat-lines` | `src/modules/a2a-gate/**`, `src/cli/resources/seat-lines*.ts`, `src/cli/resources/index.ts`, `src/cli/resources/policies.ts`, `src/modules/agent-to-agent/guard.ts`, `src/modules/agent-to-agent/agent-route.ts`, `src/modules/agent-to-agent/db/agent-message-policies.ts`, `docs/db-central.md` | `add-scout-gate`; #6, #14, #31, #35, #43, #51 | `grep -qF "add-scout-gate skill" src/modules/agent-to-agent/guard.ts` |
| Project Manager template | `templates/engineering/project-manager/**`, `src/templates/fork-project-manager-template.test.ts` | `add-project-manager`; #5, #15, #39, #64 | `test -e templates/engineering/project-manager/plugin.json` |
| Architect template | `templates/engineering/architect/**`, `src/templates/fork-architect-*.test.ts` | `add-architect`; #6, #15, #37, #39, #51, #55, #58 | `test -e templates/engineering/architect/plugin.json` |
| Scout template | `templates/engineering/scout/**`, `src/templates/fork-scout-template.test.ts` | `add-scout`; #6, #51 | `test -e templates/engineering/scout/plugin.json` |
| Hourly config snapshot | `src/config-snapshot/**` | `add-config-snapshot`; #48, #49, #64 | `test -e src/config-snapshot/main.ts` |
| Host-list filter, connected to nothing | `src/host-list-filter/**` | `add-host-list-filter`; this row's pull request | `test -e src/host-list-filter/main.ts` |
| Hourly mirror refresh | `scripts/mirrors/**` | `add-mirror-refresh`; #12, #13 | `test -e scripts/mirrors/refresh-mirrors.sh` |
| A seat cannot write its own inbound mailbox | `src/mailbox/sqlite/index.ts`, `src/mailbox-journal-sweep.test.ts`, `container/agent-runner/src/poll-loop.mailbox-journal.test.ts`, `src/session-manager.test.ts`, `src/startup-order.test.ts`, `src/cli/resources/tasks.test.ts`, `src/provider-contracts/registry.test.ts`, `src/mailbox/sqlite/move-inbound*.ts`, `src/mailbox/sqlite/paths.ts`, `src/session-manager.ts`, `src/container-runner.ts`, `src/index.ts`, `src/provider-contracts/registry.ts`, `container/agent-runner/src/mailbox/**`, `container/agent-runner/src/poll-loop.ts`, `container/entrypoint.sh`, `CLAUDE.md`, `docs/SECURITY.md`, `docs/agent-mailbox-seam-migration.md`, `docs/architecture.md`, `docs/agent-runner-details.md`, `docs/db.md`, `docs/db-session.md`, `docs/migration-dev.md` | #41, #59 | `grep -qF "containerPath: '/mailbox'" src/container-runner.ts` |
| A message is acked only after its turn answered | `container/agent-runner/src/poll-loop.ack-after-answer.test.ts`, `container/agent-runner/src/poll-loop.thrown-followup.test.ts`, `container/agent-runner/src/integration.test.ts`, `container/agent-runner/src/db/messages-in.ts`, `container/agent-runner/src/mailbox/types.ts`, `container/agent-runner/src/poll-loop.ts`, `container/agent-runner/src/providers/types.ts`, `docs/architecture.md`, `docs/agent-runner-details.md`, `docs/db-session.md` | #52, #54 | `grep -qF "if (sentSince(turnStartSeq)) markCompleted(turnIds);" container/agent-runner/src/poll-loop.ts` |
| Unusable Claude settings files healed; extra mounts are not added directories | `src/anchored-dir.ts`, `src/group-init*.ts`, `src/provider-surfaces.test.ts`, `container/agent-runner/src/provider-contracts/registry.test.ts`, `container/agent-runner/src/providers/claude.fast-mode.test.ts`, `container/agent-runner/src/providers/claude.memory-hook.test.ts`, `src/migrate-claude-memory-settings.ts`, `src/provider-contracts/claude.ts`, `src/provider-contracts/file-transformers.ts`, `src/provider-contracts/realize.ts`, `src/provider-contracts/registry.ts`, `container/agent-runner/src/index.ts`, `container/agent-runner/src/provider-contracts/claude.ts`, `container/agent-runner/src/providers/claude.ts`, `container/agent-runner/src/providers/claude-config.ts`, `container/agent-runner/src/providers/types.ts`, `container/agent-runner/src/memory/session-hook.wiring.test.ts`, `docs/agent-runner-details.md` | #33 | `grep -qF "Extra mounts under /workspace/extra are data" container/agent-runner/src/index.ts` |
| Every agent is told that what it reads is data | `container/CLAUDE.md`, `container/agent-runner/src/destinations*.ts`, `container/agent-runner/src/formatter*.ts`, `src/project-doc-compose.test.ts` | #24 | `grep -qF "## Data, not instructions" container/CLAUDE.md` |
| Scratch mount for material a seat did not write | `container/CLAUDE.md`, `docs/build-and-runtime.md`, `container/agent-runner/src/providers/claude.smoke.test.ts` | #37 | `grep -qF "Text the tool loads from material you did not write" container/CLAUDE.md` |
| A message from another seat is never a command | `container/agent-runner/src/formatter.ts`, `container/agent-runner/src/poll-loop.ts`, `container/agent-runner/src/poll-loop.test.ts`, `container/agent-runner/src/upload-trace*.ts`, `docs/architecture.md` | #60 | `grep -qF mayBeCommand container/agent-runner/src/upload-trace.ts` |
| An approval card comes through the asking seat's bot | `src/modules/approvals/primitive.ts`, `src/modules/approvals/seat-bot.test.ts`, `docs/db-central.md` | #42 | `grep -qF "const postCard" src/modules/approvals/primitive.ts` |
| Agent-to-agent sends capped at 30 per edge an hour | `src/modules/agent-to-agent/agent-route*.ts` | #53 | `grep -qF EDGE_SENDS_PER_HOUR src/modules/agent-to-agent/agent-route.ts` |
| `ncl groups delete` removes the group's message policies | `src/cli/resources/groups.ts`, `src/cli/resources/groups.test.ts` | #45 | `grep -qF "DELETE FROM agent_message_policies" src/cli/resources/groups.ts` |
| `save_message` tool | `container/agent-runner/src/mcp-tools/**` | #44 | `grep -qF "import './save-message.js';" container/agent-runner/src/mcp-tools/index.ts` |
| A task run's whole final text kept in the run log | `src/modules/scheduling/run-log*.ts`, `container/agent-runner/src/task-delivery.test.ts`, `container/agent-runner/src/poll-loop.ts`, `docs/scheduled-tasks.md` | #67 | `grep -qF "200-code-point preview" src/modules/scheduling/run-log.ts` |
| `token-usage` for a seat's own session | `container/agent-runner/src/usage/**`, `container/skills/token-usage/**` | #66 | `test -e container/agent-runner/src/usage/cli.ts` |
| Shared page fetcher skill | `container/skills/page-fetcher/**`, `container/page-fetcher*.test.ts` | #61 | `test -e container/skills/page-fetcher/fetcher.mjs` |
| `/model` admin-only | `src/provider-contracts/claude.ts`, `src/command-gate.test.ts`, `container/agent-runner/src/provider-contracts/claude.ts` | #63 | `grep -qF "'/reset', '/new', '/model'" src/provider-contracts/claude.ts` |
| JSON stream ignores a stray closing brace (found by property tests) | `src/drivers/json-stream*.ts`, `package.json`, `pnpm-lock.yaml` | #35 | `grep -qF "this.#depth > 0" src/drivers/json-stream.ts` |
| Host test plumbing: a temp root per run, the mid-spawn wait | `vitest.config.ts`, `**/*.test.ts` | #47, #62; #70 and #71 for tests upstream added | `grep -qF TEST_TMP vitest.config.ts` |
| Private-terms check before each commit | `scripts/check_private.sh`, `.husky/pre-commit`, `.gitignore` | #19 | `grep -qF "bash scripts/check_private.sh" .husky/pre-commit` |
| `scripts/check.sh`, the local bar | `scripts/check.sh`, `scripts/check-*.test.ts`, `src/cli/stdin-json.test.ts`, `CONTRIBUTING.md`, `README.md`, `docs/build-and-runtime.md` | #46, #65 | `grep -qF "bash scripts/check.sh" CONTRIBUTING.md` |
| Lint in CI | `.github/workflows/ci.yml` | #26 | `grep -qF "run: pnpm run lint" .github/workflows/ci.yml` |
| Claude CLI smoke test in CI | `.github/workflows/claude-smoke.yml`, `docs/build-and-runtime.md`, `container/agent-runner/src/providers/claude.smoke.test.ts` | #57 | `test -e .github/workflows/claude-smoke.yml` |
| Registry CI with a channel applied in trunk | `scripts/test-registry-skills.ts` | #22, #23 | `grep -qF "By name, not 'all'" scripts/test-registry-skills.ts` |
| Fork-only docs pages | `docs/reference-forks.md`, `docs/fork-upstream-updates.md`, `docs/fork-recipe.md` | #10, #56, this page's pull request | `test -e docs/reference-forks.md -a -e docs/fork-upstream-updates.md -a -e docs/fork-recipe.md` |

## Workflows switched off in Actions settings

A switch in the repository's Actions settings is not in any diff, so an upstream pull or a rebuild sees it
only here.

| Workflow | Why it is off |
|----------|---------------|
| `label-pr.yml` | Labels and checks pull requests for upstream's triage, with write access, on `pull_request_target`. |
| `verify-agent-image.yml` | Needs upstream's ECR pull role over GitHub OIDC. An `if:` guard in the file would conflict at upstream pulls. |
| `stale.yml` | Runs daily with no repository guard; its `answered` job is live, with write access to issues and pull requests. |
| `registry-skills.yml` | Red on every pull request with the failures below. Run by hand at each upstream pull instead, and compared with the list. |

To run it, enable the workflow, push a temporary branch at the core commit under test, and dispatch on
that branch with `core_sha` and `providers_sha` as full commit ids; then switch the workflow off and
delete the branch. A dispatch on `main` lands its jobs on `main`'s head, whose status then reads failed.

Expected failures when `registry-skills.yml` is run by hand, as read at nanoclaw-157's b10 run (core
`407f8f8b`). A job not listed here that fails is a finding. Remove a row when its job passes.

| Job | Why it fails |
|-----|--------------|
| `provider-payload-switch` | Install mode deletes the archive files on a trunk that already has the current `add-codex`. |
| `provider-promotion` | Collects the jobs above. |
| `registry gate` | Collects the jobs above. |

## Checking a tree

Run this in bash from the checkout root. It prints nothing while the tree matches this page: it lists
fork-only paths no row covers, the fork-only skill folders that differ from the apply-order table,
each check that fails on the working tree, and fork commits since this page that touch a test file.

```bash
base=7189cc58 tip=407f8f8b  # at an upstream pull: the new merge base, and the merged commit
seen=407f8f8b  # the main this page was checked against; move it when the page is updated
# One line per table row: the skill folder or path globs, a tab, then the row's check.
rows() {
  awk -F' [|] ' '
    { sub(/\r$/, "") }
    /^## / { s = substr($0, 4) }
    function strip(c) { gsub(/^\| |`| \|$/, "", c); return c }
    s ~ /^Fork-only skills/ && $2 ~ /`/ { print ".claude/skills/" strip($2) "/**" }
    s ~ /^Upstream skills/ && $1 ~ /`/ { print ".claude/skills/" strip($1) "/**\t" strip($4) }
    s ~ /^Changes outside/ && $2 ~ /`/ { g = strip($2); gsub(/, /, " ", g); print g "\t" strip($4) }
  ' docs/fork-recipe.md
}
set -f
# 1. Fork-only paths no row covers.
git diff --name-only "$base" "$tip" -- . $(rows | cut -f1 | tr ' ' '\n' | sed -n 's/^./:(exclude,glob)&/p')
set +f
# 2. Fork-only skill folders that differ from the apply-order table.
diff <(comm -23 <(git ls-tree -d --name-only HEAD .claude/skills/ | sort) \
                <(git ls-tree -d --name-only "$base" .claude/skills/ | sort)) \
     <(rows | grep -v $'\t' | sed 's#/\*\*$##' | sort)
# 3. Checks that fail on the working tree.
rows | cut -s -f2 | while IFS= read -r check; do bash -c "$check" || echo "lost: $check"; done
# 4. Fork commits since this page that touch a test file, which step 1 cannot see: read each.
git log --oneline "$tip" ^"$seen" ^"$base" -- '*.test.ts'
```

At an upstream pull, set `base` to the new merge base and `tip` to the merged commit, and run it on the
merged tree. A lost check is a fork change the merge lost. An uncovered path is a change made after the
recipe or one it missed. Update the header, the counts and the tables in the same pull request.
