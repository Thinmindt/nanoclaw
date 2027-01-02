# Upstream updates on this fork

This page belongs to this fork; upstream has no copy. It says how upstream changes reach the fork: upstream's
`/update-nanoclaw` runs in a clone and stops before cutover, its result lands as a fork pull request, and
`deploy-live` ships the merge. Line numbers are as of the fork `main` commit that last changed this page.
Every fork-only change, and what carries it, is listed in [fork-recipe.md](fork-recipe.md).

## Why the run stops before cutover

At cutover the updater resets the checkout it runs in to the commit it built and validated in its staging
worktree (`scripts/update/transaction.ts:1024`; that commit is the staging worktree's `HEAD`, `:297`). That
commit is made on this machine and `origin` lacks it, so on the live install `deploy-live`'s next
`git merge --ff-only origin/main` could not fast-forward, and the change would reach live without the fork's
review.

So the run stops in phase `validated`, where `validate` ends (`scripts/update/transaction.ts:577`). The service
stop, the snapshot and the reset all happen in `cutover` (`:1015-1024`), so a run that stops there leaves the
checkout's `HEAD` and tree as they were.

## What `/update-nanoclaw` runs

The skill extracts `scripts/` from the upstream remote's `main` with `git archive` and runs that copy's
controller, never the checkout's own (`.claude/skills/update-nanoclaw/SKILL.md:88`, `:102-104`). A change to
this fork's `scripts/` therefore never runs in an update; only the fork's tests reach it. A fix to the updater
belongs upstream. Each run executes upstream's controller as it is that day, so check its phase names against
this page before relying on them. The fork's `scripts/skill-apply.ts` and `scripts/update-skills.ts` differ from
upstream's (the fork's registry-remote rule, `scripts/registry-remote.ts`), so this page cites upstream's copy of
those two at `7189cc58`, the upstream commit the fork last merged.

## The channel

The fork follows **stable**. Stable is the channel when `.env` has no `NANOCLAW_UPDATE_CHANNEL`
(`scripts/update/channel.ts:107`). It takes the newest annotated release tag on the upstream remote
(`:142-154`, `:176`) and stops with `AheadOfReleaseError` when the checkout's upstream history is newer than that
release (`:184-186`). The fork last merged upstream `main` up to `7189cc58` (what
`git merge-base origin/main upstream/main` returns), past upstream's newest release
when this page was written (`v2026.11.0`), so the first run waits for upstream's next release. When the skill
asks whether to switch to edge (`.claude/skills/update-nanoclaw/SKILL.md:115-119`), the answer is stable.

## Running an update

No update has gone through these steps yet: they, and the timing of breaking items below, are untried until the
first real run.

1. **Use a clone of the fork at `origin/main`, never the live checkout.** A run adds a backup branch, a tag and
   a staging worktree to the repository it runs in (`scripts/update/transaction.ts:340-342`) until `abandon`
   removes them (`:1202-1204`). The clone needs:
   - `node_modules` (`pnpm install --frozen-lockfile`), so `pnpm exec tsx` can start the controller
     (`.claude/skills/update-nanoclaw/SKILL.md:102-104`);
   - `origin` set to the fork, as `git clone` leaves it, and no `NANOCLAW_REGISTRY_REMOTE` or
     `NANOCLAW_CHANNELS_REMOTE` exported that names another remote: upstream's refresh takes the exported name
     first, else the first remote that carries `channels`, origin first (upstream's `scripts/update-skills.ts:205-225`),
     and `add-discord` copies its files from that remote's `channels` (`.claude/skills/add-discord/SKILL.md:23-29`).
     The skill adds the `upstream` remote itself when it is missing (`.claude/skills/update-nanoclaw/SKILL.md:47-58`);
   - network access, for those fetches;
   - a `.private-terms`, copied from the live checkout, since git ignores it and a clone has none. `validate`
     installs dependencies in the staging worktree (`scripts/update/transaction.ts:547`), and from then on the
     pre-commit hook checks a commit made there against the clone's list. With no list it refuses the commit.
     Commits made before that install, such as the merge, are not checked: run `bash scripts/check_private.sh` in
     the staging worktree before the push in step 4;
   - a `.env` with `NANOCLAW_GATEWAY_PROVIDER` set as on live. When gateway code changed, `validate` selects a
     gateway (`scripts/update/transaction.ts:511-523`) from that key in the clone's `.env`
     (`setup/gateways/selection.ts:35-36`, `:50-51`). Without it, it throws unless exactly one gateway is
     detected as installed (`:53-54`, `:79-81`).
2. **Run `/update-nanoclaw` to `validated`.** At the one confirmation before cutover
   (`.claude/skills/update-nanoclaw/SKILL.md:193-194`), answer no.
3. **Copy the breaking items.** Run `status` (`.claude/skills/update-nanoclaw/SKILL.md:183-186`) and copy every
   entry under `requirements` (`scripts/update/transaction.ts:1226`) into the pull request's checklist. Each is a
   `[BREAKING]` line the merged range adds to `CHANGELOG.md` (`:235-240`, `:301`).
4. **Push and open the pull request.** The staging branch is `update-nanoclaw/<id>`
   (`scripts/update/transaction.ts:334`), holding the upstream merge (`:369`), the payload refresh commit
   (`:499`) and, when gateway code or the selected gateway's skill changed, the gateway commit (`:539`). Push it to the fork as a `feature/*`
   branch and open the pull request against the fork's `main`.
5. **Then `abandon`.** It deletes the staging branch (`scripts/update/transaction.ts:1202`, `:1120`), so it comes
   after the push, never before.

## The pull request

- **The breaking-items checklist.** One line per `requirements` entry from step 3, each marked done or not
  applicable, with what was done on live. The updater's own gate needs cutover (`ack` at
  `scripts/update/transaction.ts:1052`, `finish` at `:1067`), and the next run measures from the checkout's new
  `HEAD` (`:325`, `:301`), so after the merge nothing lists these items again.
- **The reviewer's check.** Before merging, the reviewer lists the `+` lines containing `[BREAKING]` in
  `git diff --unified=0 origin/main...<branch> -- CHANGELOG.md` and finds one checklist line for each. That is
  the `requirements` list (`scripts/update/transaction.ts:235-240`, `:301`), because the run measured from the
  clone's `HEAD` at prepare (`:325`), the pull request's merge-base with `main`.
- **When each item is done.** An item that needs the new code on live before the host starts is done by hand
  with the host down, as the updater does it: it stops the service and drains the containers
  (`scripts/update/transaction.ts:1019-1021`), resets (`:1024`) and starts the host only after the items
  (`:1084-1085`). In the same order: stop the service, then this install's agent containers, which the host's
  own stop leaves running (`scripts/update/service.ts:395-397`; the drain's filter is the install label,
  `:417-419`). Then run `deploy-live --no-restart`, which needs no running host, do the item, and start the host
  with `setup/lib/restart.sh` from the live checkout, whatever `deploy-live` planned: it restarts the service and
  waits for the new host (`setup/lib/restart.sh:59`, `:94-96`). If `deploy-live` stops before it fast-forwards,
  the checkout is unchanged and the same script starts the old host; if a step fails after, follow the way back
  it prints first. Every other item is done before the merge or after the deploy, and its line says which.
- **The skills' patches and the list of uncarried changes.** On the branch, bring the patches up to date, remake the
  list and get the owner's yes to what moved ([the skill check](fork-recipe.md#the-skill-check)). In the form, the
  update is "Not a skill: version bump".
- **Merge commit only, never squash or rebase.** Stable measures the fork's upstream history by
  `git merge-base HEAD <upstream>/main` (`scripts/update/channel.ts:184`). A squash or rebase leaves no upstream
  commit in the fork's history, so the merge-base stays where it was and the next run takes the merged release
  as new. After the merge, `git merge-base origin/main upstream/main` is the release's commit.

## Payload twins

The refresh copies each skill's payload over the installed file, with no merge: in refresh mode every copy
applies (upstream's `scripts/skill-apply.ts:181-182`), from the registry branch or from the skill's own folder
(`:698-723`). It refreshes every installed channel and provider, found from the barrel imports
(upstream's `scripts/update-skills.ts:173-202`), and the selected gateway when gateway code or that gateway's own skill
changed (`scripts/update/transaction.ts:504-539`). On this fork that is `add-discord` (`src/channels/index.ts:10`),
`add-codex` (`src/providers/index.ts:7`) and `add-onecli`, the gateway the fork runs.

So an edit to a file that `add-onecli` or `add-codex` installs lands in both the skill's payload and the tree,
and an edit to one of `add-discord`'s five copied files (`.claude/skills/add-discord/SKILL.md:23-29`) lands in
the tree and on the fork's `channels` branch. Otherwise the next update's refresh silently puts the old copy
back.

## Deploying the merge

`deploy-live`, the install's deploy script, is kept outside this repository. It does the live work that
cutover and finish would have done:

- It fetches `origin` and plans from the files changed between live `HEAD` and `origin/main`, so files that
  arrived through the updater's merge count like any other; then it fast-forwards with
  `git merge --ff-only origin/main`.
- It installs (`pnpm install --frozen-lockfile`) when `package.json` or `pnpm-lock.yaml` changed, and builds on
  an install or on a non-test change under `src/` or to `tsconfig.json`.
- It rebuilds the agent image (`container/build.sh`) when a file the Dockerfile copies in changed. Other
  `container/` files are mounted into agent containers at spawn and need no image.
- It always stamps the upgrade marker (`pnpm exec tsx scripts/upgrade-state.ts set`) after those steps and
  before any restart; a failed step stops it before the stamp. Without a marker that matches the checkout the
  host exits at start (`src/upgrade-state.ts:159`, `:218`); the stamp is the step `docs/upgrade-recovery.md:53-61`
  asks of any upgrade flow of one's own.
- It restarts when it built, through `setup/lib/restart.sh`, which waits for a response from the new host
  (`:94-96`). With `--no-restart` it still builds and stamps but leaves the old host running.

What cutover and finish do that it does not: the mutable-state snapshot and automatic rollback
(`scripts/update/transaction.ts:1022`, `:1038`), draining agent containers before the change (`:1021`; running
agents take new code at their next start), writing `NANOCLAW_GATEWAY_PROVIDER` to `.env` (`:1030`; live's
`.env` must already have it), and the breaking-change gate (the checklist above stands in for it). It lists
changed skills but does not run their live steps.

This page replaces the fork's earlier rule, which kept `/update-nanoclaw` off the live install and brought
upstream in by cherry-picks or hand merges in fork pull requests.
