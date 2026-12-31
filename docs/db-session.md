# NanoClaw — Per-Session DB Schema

Reference for the two SQLite files each session owns: `inbound.db` (host writes, container reads) and `outbound.db` (container writes, host reads). Start with [db.md](db.md) for the three-DB overview, the single-writer rule, and the cross-mount visibility constraints.

Schemas live in `src/mailbox/sqlite/schema.ts` as the `INBOUND_SCHEMA` and `OUTBOUND_SCHEMA` constants. Both files are created by `ensureSchema()` in `src/mailbox/sqlite/session-db.ts` when a new session folder is provisioned.

---

## 1. Session folder layout

```
data/v2-sessions/<agent_group_id>/<session_id>/      ← mounted read-write at /workspace
  outbound.db             ← container writes, host reads (read-only open)
  .heartbeat              ← mtime touched by container (not a DB write)
  inbox/<message_id>/     ← user attachments, decoded from inbound message content
  outbox/<message_id>/    ← attachments the agent produced
data/v2-sessions/<agent_group_id>/.inbound/<session_id>/   ← mounted read-only at /mailbox
  inbound.db              ← host writes, container reads
```

`inbound.db` lives in a host-only folder that the container mounts read-only (`src/container-runner.ts`), so a seat cannot write the messages, tasks or answers it receives. The runner also opens it with `{ readonly: true }` (`container/agent-runner/src/mailbox/sqlite/connection.ts`, the one path constant). Because the reader cannot roll back a journal the host left mid-write, a failed read is retried on the next poll; the host's sweep opens the file read-write and clears it.

One session = one folder for outbound plus one host-only folder for inbound. The `agent_group_id` parent directory also holds per-group state (`.claude-shared/`) that is shared across every session of that agent group. (The agent-runner source is not copied per group — it's a shared read-only mount from `container/agent-runner/src` into every container; see `src/container-runner.ts`.)

Path helpers: `src/mailbox/sqlite/paths.ts` (`inboundDbPath()`, `outboundDbPath()`, `inboundMailboxDir()`; the only place the host builds these) and `src/session-manager.ts` (`sessionDir()`, `heartbeatPath()`).

Installs from before this layout had `inbound.db` inside the session folder. The host moves each one once, at start, before anything opens a mailbox (`src/mailbox/sqlite/move-inbound.ts`): it refuses to run, and the host does not start, while the runtime lists a running session container; it creates a file with its own schema and copies only the rows in (a trigger or view in the old file stays behind); it logs and skips an old path that is not a regular file; and it writes `data/v2-sessions/.inbound-moved`, after which the old path is never read. To go back, see the roll-back section of [agent-mailbox-seam-migration.md](agent-mailbox-seam-migration.md).

---

## 2. Inbound DB (`inbound.db`)

Host-owned, container-read-only. Schema constant: `INBOUND_SCHEMA` in `src/mailbox/sqlite/schema.ts`.

### 2.1 `messages_in`

Every message landing in the session: user chat, scheduled task, recurring task, question response, internal system message.

```sql
CREATE TABLE messages_in (
  id             TEXT PRIMARY KEY,
  seq            INTEGER UNIQUE,           -- EVEN only (host assigns) — see §3
  kind           TEXT NOT NULL,
  timestamp      TEXT NOT NULL,
  status         TEXT DEFAULT 'pending',   -- pending|completed|failed|paused
  process_after  TEXT,
  recurrence     TEXT,                     -- cron expr for recurring
  series_id      TEXT,                     -- groups occurrences of a recurring task
  tries          INTEGER DEFAULT 0,
  trigger        INTEGER NOT NULL DEFAULT 1, -- 0 = context only (don't wake), 1 = wake agent
  platform_id    TEXT,
  channel_type   TEXT,
  thread_id      TEXT,
  content        TEXT NOT NULL,            -- JSON; shape depends on kind
  source_session_id TEXT,                  -- the session that wrote it: agent-to-agent return path, or a seat broadcast
  on_wake        INTEGER NOT NULL DEFAULT 0 -- 1 = only deliver on container's first poll
);
CREATE INDEX idx_messages_in_series ON messages_in(series_id);
```

Content shapes: see [api-details.md §Session DB Schema Details](api-details.md#session-db-schema-details).

**Writers (host):** the SQLite mailbox implementation in `src/mailbox/sqlite/`; sequence allocation and task SQL remain private to that driver.
**Reader (container):** `container/agent-runner/src/db/messages-in.ts` — polls `status='pending' AND kind != 'system' AND (process_after IS NULL OR process_after <= now)`. A `system` row (a question's answer, an `ncl` reply) is read only by the tool that waits for it, by id, and `countDueMessages` leaves it out too.

### 2.2 `delivered`

Host writes here after handing a `messages_out` row to the channel adapter. Container reads `platform_message_id` to target edits and reactions. For a message to another agent it is the id of the copy in that agent's inbox, and null when the message waited for approval; the container also matches it to number a reaction from that agent.

```sql
CREATE TABLE delivered (
  message_out_id      TEXT PRIMARY KEY,
  platform_message_id TEXT,
  status              TEXT NOT NULL DEFAULT 'delivered',  -- delivered|failed
  delivered_at        TEXT NOT NULL
);
```

Writer: `markDelivered()` / `markDeliveryFailed()` in `src/mailbox/sqlite/session-db.ts`. Older session DBs are brought up to schema lazily by `migrateDeliveredTable()`.

A `failed` row is one the host gave up on. After three failed sends, at once when no send can deliver it (no delivery adapter, or no channel or address), or an hour after a send was parked and never settled (`OVERDUE_GIVE_UP_MS`), the sending session gets one line in `messages_in` naming the message, the destination, and the attempt count and error or, for the parked send, that it may still arrive: a `chat` row from sender `system` with `trigger = 0`, so it wakes nothing. A per-series task session (`system:tasks:<series>`) gets the line in its run log instead, and the legacy shared task thread (`system:tasks`) only in the host log. The sweep's give-up of an inbound message that asked for a turn and is not itself a failure notice leaves a line of its own the same way, naming the message and the reason. A read-only run's refused send is also `failed`, with its own notice ([architecture.md](architecture.md#a-message-given-up-on)).

### 2.3 `destinations`

Projection of the central `agent_destinations` table (see [db-central.md §1.10](db-central.md#110-agent_destinations)) for this session's agent. The container resolves `to="name"` against this table; if the row is absent, the send is rejected as `unknown destination`.

```sql
CREATE TABLE destinations (
  name           TEXT PRIMARY KEY,
  display_name   TEXT,
  type           TEXT NOT NULL,   -- 'channel' | 'agent'
  channel_type   TEXT,            -- for type='channel'
  platform_id    TEXT,            -- for type='channel'
  agent_group_id TEXT             -- for type='agent'
);
```

Rewritten wholesale (DELETE + INSERT in a transaction) by `writeDestinations()` on every container wake and on demand when wiring changes mid-session. The comment on the table in `src/db/schema.ts` is the canonical statement of the refresh semantics.

### 2.4 `session_routing`

Single-row (`id=1`): the chat this session is bound to. Read by the tools that take no
destination (`ask_user_question`, `send_card`) and to detect a task session from its
`system:tasks:<id>` thread id. Not the source of a reply's thread — `thread_id` is null for
every session that isn't per-thread, so replies resolve their thread from the `messages_in` row
being answered (falling back to the channel's latest row) instead.

```sql
CREATE TABLE session_routing (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  channel_type TEXT,
  platform_id  TEXT,
  thread_id    TEXT
);
```

Written by `writeSessionRouting()` on every container wake, derived from `sessions.messaging_group_id` + `sessions.thread_id`.

---

## 3. Sequence numbering invariant

Every message (in or out) gets a monotonic integer `seq`, unique *within the session* across both tables.

- **Host writes even seq** (2, 4, 6, …) to `messages_in` — `nextEvenSeq()` in `src/mailbox/sqlite/session-db.ts`.
- **Container writes odd seq** (1, 3, 5, …) to `messages_out` — logic at `container/agent-runner/src/db/messages-out.ts:54` (`max % 2 === 0 ? max + 1 : max + 2`), reading `MAX(seq)` across *both* tables to preserve global ordering.

Why disjoint? `seq` is the agent-facing message ID. When the agent calls `edit_message(seq=5)` or `add_reaction(seq=6)`, `getMessageIdBySeq()` uses the parity to route the lookup: odd → `messages_out`, even → `messages_in`. The parity alone disambiguates without a join. Collisions would break editing.

If you add a code path that writes to either table, preserve parity — the invariant isn't enforced by a constraint, only by the two helper functions.

---

## 4. Outbound DB (`outbound.db`)

Container-owned, host reads only. Schema constant: `OUTBOUND_SCHEMA` in `src/mailbox/sqlite/schema.ts`.

### 4.1 `messages_out`

Everything the agent produces: chat replies, edits, reactions, cards, question sends, agent-to-agent messages, system actions.

```sql
CREATE TABLE messages_out (
  id            TEXT PRIMARY KEY,
  seq           INTEGER UNIQUE,   -- ODD only (container assigns) — see §3
  in_reply_to   TEXT,
  timestamp     TEXT NOT NULL,
  deliver_after TEXT,
  recurrence    TEXT,
  kind          TEXT NOT NULL,    -- chat|chat-sdk|system|…
  platform_id   TEXT,
  channel_type  TEXT,
  thread_id     TEXT,
  content       TEXT NOT NULL     -- JSON; operation lives inside (edit/reaction/card/…)
);
```

Content shapes: see [api-details.md §Session DB Schema Details](api-details.md#session-db-schema-details).

**Writer (container):** `writeMessageOut()` in `container/agent-runner/src/db/messages-out.ts`.
**Readers (host):** `src/delivery.ts` (polling delivery), `getMessageIdBySeq()` / `getRoutingBySeq()` for edit/reaction targeting.

### 4.2 `processing_ack`

Container-side status for each `messages_in.id` it has touched. The host polls this and syncs status back into `messages_in` — this avoids the container ever writing to `inbound.db`.

```sql
CREATE TABLE processing_ack (
  message_id     TEXT PRIMARY KEY,
  status         TEXT NOT NULL,      -- processing|completed|failed
  status_changed TEXT NOT NULL
);
```

A messages_in row is acked only after the turn that carried it produced a result or a terminal failure status. The runner (`processQuery` in `container/agent-runner/src/poll-loop.ts`) marks a row `processing` when its turn starts (a follow-up pushed while another turn is answered waits unclaimed, so a long silent tool call ahead of it does not read to the host as a stuck claim) and `completed` at that turn's result. On a provider whose push would join the running turn instead (Codex, `steersRunningTurn`), a follow-up is not pushed until that turn's result, so it gets a turn and a result of its own. The Claude CLI instead folds a follow-up pushed during a tool call into the running turn, and may run follow-ups sent close together as one turn; the result then lists the inputs it answered, the provider reports how many (`answeredInputs`), and the follow-ups it folded in are settled with that turn's rows, as below, and never get a turn of their own. A result that lists none (the SDK leaves the list off a delivery failure) settles one input, as before. A provider failure (a rate limit, a 5xx, an SDK crash mid-turn, a stream that ends with no result) in a turn that sent nothing, no `chat` or `chat-sdk` row since the turn began, leaves that turn's rows `processing`; the rows of follow-ups folded into it are claimed then, and the heartbeat is stamped a millisecond after that claim, so the host does not read them as stuck. Follow-ups still queued when the stream ends were never claimed, and the runner's next batch takes them. A failed turn that sent something is acked `completed`, so nothing it said is said twice; so are a turn cancelled by a slash command and the turns queued behind it. A task run stopped by a usage cap is the exception: its rows are acked `failed` at the result, sent or not, so the run counts as failed and is not retried. That holds for a task run folded into a capped turn too, while a chat message folded into a capped task run is settled as above.

A row can also be marked before its `messages_in` row exists: `qr-<questionId>`, `completed`, says nothing waits for that question's answer any more, and the host refuses a later tap on its card ([architecture.md](architecture.md#pending-question-flow)).

A live container hides its `processing` rows and does not retry them. Host-side sync: `applyProcessingAcks()` in `src/reconcile-session.ts` mirrors only terminal statuses into `messages_in`: a `failed` or `script-skip:error` ack lands `failed`, any other `completed`. The host's sweep resets `processing` rows to pending, with tries+1 and a backoff, after it kills the container, and marks them failed at its retry limit; for a message that asked for a turn and is not itself a failure notice, it then tells the session and, once and waking nothing, the message's sender ([architecture.md](architecture.md#a-message-given-up-on)). It kills a running container 60 to 120 s after a claim that no SDK event postdates, or 30 minutes after the last SDK event; a rate limit comes after events, so it takes the 30-minute path, and steady traffic defers it. On container startup, stale `processing` entries get cleared, so a container restarted for another reason (`restartAgentGroupContainers` in `src/container-restart.ts`) runs its claimed rows again with tries unchanged.

### 4.3 `session_state`

Persistent container-owned KV store. Main consumer is the Chat SDK session ID — storing it here lets the agent's conversation resume across container restarts. Cleared by `/clear`.

The host reads one key, `running_work` (`getRunningWork()` in `src/mailbox/sqlite/session-db.ts`): how much the Claude provider has running, the turn in progress plus helpers and background commands left running, so a seat that has answered can still count as working before a gateway restart. The runner sets it to 0 when it picks up a batch and when a query ends. No row reads as 0. Codex reports no count, so a sub-agent it leaves running isn't seen.

```sql
CREATE TABLE session_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

Access: `container/agent-runner/src/db/session-state.ts`.

### 4.4 `container_state`

Single-row (`id=1`) tool-in-flight tracker. The container records the currently-running tool on `PreToolUse` and clears it on `PostToolUse`/`PostToolUseFailure`; the host reads it during the stale-container sweep to widen its stuck-tolerance window when `Bash` is running with a user-declared `timeout` over the normal threshold, so long-running scripts aren't killed as "stuck".

```sql
CREATE TABLE container_state (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  current_tool             TEXT,
  tool_declared_timeout_ms INTEGER,
  tool_started_at          TEXT,
  updated_at               TEXT NOT NULL
);
```

- **Writer (container):** the SQLite mailbox driver records tool state in `container/agent-runner/src/mailbox/sqlite/connection.ts`.
- **Reader (host):** `getContainerState()` in `src/mailbox/sqlite/session-db.ts`; consumed through the mailbox contract by the sweep.
- `CREATE TABLE IF NOT EXISTS` — forward-compatible with `outbound.db` files created before this table existed; `getContainerState()` returns `null` if the table or row is absent.

---

## 5. Schema evolution

Unlike the central DB, session DBs do **not** go through numbered migrations. Both schemas in `src/mailbox/sqlite/schema.ts` use `CREATE TABLE IF NOT EXISTS`; older files are patched lazily by the SQLite driver.

If you add a column to either schema, add a matching lazy migration for existing session folders, and prefer nullable columns or defaulted values so no data backfill is required.

`ncl sessions check [--group <id>] [--json]`, an operator-only verb (an agent seat is refused), reports on every session's files: each file's schema shape against these constants (a missing table, a missing column or an extra one is a line), its size and any journal file beside it, its rows per table and how long its oldest undelivered row has waited (on `inbound.db` a row `countDueMessages` counts, a due, waking row still `pending` that is not a `system` one; on `outbound.db` a due row with no `delivered` row; an hour or more is a finding), and which closed task sessions still hold their folder, inbound folder or context file, with the command that removes it, or a note that no verb does yet. It writes nothing: every file is opened read-only, never through the mailbox layer, whose first open runs the lazy migrations, and a file with a `-wal` beside it, or one whose header asks for WAL, is not opened at all, since a read-only open of a WAL file creates a `-wal` and a `-shm`. The scan runs synchronously inside the host process, so delivery waits until it finishes; only a read caught mid-write, retried for up to a second, lets the host run while it waits between tries. The expected shape comes from executing the constants, so a column added to a constant without a lazy migration makes every older file read "missing", and a migration that adds a column the constant lacks makes every migrated file read "extra". A test in `src/cli/resources/sessions-check.test.ts` runs the two lazy migrations on a legacy file and keeps `messages_in` and `delivered` in step with `INBOUND_SCHEMA`; the host runs no lazy migration on any other table. Another holds the container's own `session_state` and `container_state` DDL, its ALTERs included, to `OUTBOUND_SCHEMA`.
