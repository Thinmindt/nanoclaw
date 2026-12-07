# Upstream updates on this fork

This page belongs to this fork; upstream has no copy. It says how upstream changes reach the fork and why
`/update-nanoclaw` is not run on the live install. Line numbers are as of fork `main` at `1e85ae90`.
Every fork-only change, and what carries it, is listed in [fork-recipe.md](fork-recipe.md).

## How upstream reaches this fork

Upstream commits come in on a `feature/*` branch, as cherry-picks or as a merge of upstream `main` up to a
chosen commit, and land through a fork pull request like any other change. Upstream's fix #4118 (upstream `0b2f1ff4`) is `f1c0fdaf` here, carried by fork pull
request #41 (`417236a0`).

The live install moves only by `deploy-live`, the install's deploy script, kept outside this repository.
It fetches `origin` and fast-forwards the live `main` to `origin/main` with `git merge --ff-only`.

The fork last merged upstream `main` up to `7189cc58` (2026-12-03), which is what `git merge-base
origin/main upstream/main` returns, by merge commit `2e22bae0`. That merge took upstream's move to OneCLI 1.45
grants (`04745724`) while the live gateway stayed on 1.42: the grants code attaches nothing on a gateway
without the grants route. The root `chat` package and every `@chat-adapter/*` pin are at 4.41.1, with
upstream's patch for the Discord adapter registered in `package.json`. This fork's `channels` branch does
not carry upstream's `discord-gateway.test.ts`, so trunk keeps that test instead of `add-discord` copying it.

## What `/update-nanoclaw` runs

The skill extracts `scripts/` from the upstream remote's `main` with `git archive` and runs that copy's
controller, never the checkout's own (`.claude/skills/update-nanoclaw/SKILL.md:88`, `:102-103`).
A change to this fork's `scripts/update/` therefore never runs in an update; only the fork's tests reach it.
A fix to the updater belongs upstream.

## What the stable channel reads

Stable is the channel when `.env` has no `NANOCLAW_UPDATE_CHANNEL` (`scripts/update/channel.ts:88-89`). It
picks the newest annotated release tag that `git ls-remote --tags` lists on the upstream remote
(`scripts/update/channel.ts:124-131`). Tags in the local checkout and tags on `origin` do not count, so
cutting fork tags cannot give stable a release to pick. If the checkout's upstream history is newer than
that release, stable stops with `AheadOfReleaseError` and changes nothing (`:165-169`).

The skill picks that remote by name: `upstream` when a remote of that name exists, and its URL is never
checked (`.claude/skills/update-nanoclaw/SKILL.md:50-57`).

## What a run on the live install would do

At cutover the update resets the live checkout to the commit it built and validated in its staging
worktree (`scripts/update/transaction.ts:875`; that commit is the staging worktree's `HEAD`, `:237`). That
commit is made on this machine, so `origin` does not have it. The live `main` then holds a commit that
`origin/main` lacks, and `deploy-live`'s next `git merge --ff-only origin/main` cannot fast-forward.

This holds on either channel once a run reaches cutover: stable merges an upstream release, edge merges
upstream `main` (`scripts/update/channel.ts:156`, `:162`).

## The rule

`/update-nanoclaw` is not run on the live install. The channel stays stable, the default for an absent
key, so nothing needs setting; `set-channel` can write it explicitly
(`scripts/update-nanoclaw.ts:86-94`). Upstream changes keep arriving as cherry-picks or merges in fork pull
requests, shipped by `deploy-live`.
