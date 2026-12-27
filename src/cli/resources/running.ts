/**
 * `ncl running show` and `ncl running stop`: what is running, and a warned stop of one entry. Installed by the
 * add-playground skill, operator-only. The host also writes the list to `data/running.json` every few seconds,
 * and each stop to `data/running-stops.jsonl`. No agent's container mounts either file. With RUNNING_STOP_REQUESTS
 * set, the host also takes the workbench board's requests to stop an entry, from the file it names.
 *
 * An entry is a playground run, or a seat's conversation with everything its container has running. Stopping a
 * conversation stops the job, not the seat: the host would start a seat stopped in mid-job again on the same
 * message, so it is started again at once with a note not to go on.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../config.js';
import { restartAgentGroupContainers } from '../../container-restart.js';
import { getContainerStartedAtMs, isContainerRunning } from '../../container-runner.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { getActiveSessions, getSession } from '../../db/sessions.js';
import { envValue } from '../../env.js';
import { onHostStart } from '../../host-lifecycle.js';
import { log } from '../../log.js';
import { notifyAgent } from '../../modules/approvals/index.js';
import { FINISH_S } from '../../playground-tool.js';
import { at, playgroundRuns, WARNING_MS } from '../../restart-warning.js';
import type { Session } from '../../types.js';
import { register } from '../registry.js';
import { isSeatWorking } from './restart.js';

const LIST_EVERY_MS = 5000;
const REQUESTS_EVERY_MS = 5000;
/** Under the 30 seconds after which the board is to say that a request was not taken, so none acts after that. */
const REQUEST_MAX_AGE_MS = 20_000;
const NOTE =
  'A conversation is working while it has a message in hand, or a helper or background command running. What a ' +
  'Codex seat leaves running after its answer is not seen: that seat looks idle.';
const STOPPED_NOTE =
  "The operator stopped this job. Don't start it again until the operator says so. The job is what you were working " +
  'on before this restart, even if the message or task that asked for it is given to you again now.';

interface RunningEntry {
  /** The run's id, or the conversation's session id. */
  id: string;
  kind: 'playground run' | 'conversation';
  seat: string;
  state: 'working' | 'idle';
  /** Where a conversation is held: its room and thread, or its task. */
  conversation?: string;
  started_at?: string;
  time_limit_s?: number;
  device?: 'CPU' | 'GPU';
  /** When it will be stopped, once a stop has been asked for. */
  stop_at?: string;
}

/** The stop times asked for, by entry id. */
const stops = new Map<string, number>();
/** When the host last looked for the board's requests; unset while it takes none. */
let requestsReadAt: string | undefined;

const iso = (ms: number) => new Date(ms).toISOString();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every playground run, and every conversation whose container is up. */
async function listRunning(): Promise<{
  written_at: string;
  requests_read_at?: string;
  note: string;
  running: RunningEntry[];
}> {
  const running: RunningEntry[] = [];
  for (const [id, run] of playgroundRuns) {
    running.push({
      id,
      kind: 'playground run',
      seat: run.seat,
      state: 'working',
      started_at: iso(run.startedAt),
      time_limit_s: run.timeoutS,
      device: run.gpu ? 'GPU' : 'CPU',
    });
  }
  for (const session of await getActiveSessions()) {
    if (!isContainerRunning(session.id)) continue;
    const group = await getAgentGroup(session.agent_group_id);
    const room = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : undefined;
    running.push({
      id: session.id,
      kind: 'conversation',
      seat: group!.name,
      state: (await isSeatWorking(session)) ? 'working' : 'idle',
      conversation: [room?.name, session.thread_id].filter(Boolean).join(' '),
    });
  }
  for (const entry of running) {
    const due = stops.get(entry.id);
    if (due) entry.stop_at = iso(due);
  }
  return { written_at: iso(Date.now()), requests_read_at: requestsReadAt, note: NOTE, running };
}

onHostStart(() => {
  const file = path.join(DATA_DIR, 'running.json');
  const write = async () => {
    try {
      // Renamed into place, so a reader never sees half a list.
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(await listRunning(), null, 2));
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) {
      log.warn('Could not write the list of what is running', { err });
    }
    setTimeout(() => void write(), LIST_EVERY_MS).unref();
  };
  void write();
});

function record(line: Record<string, unknown>): void {
  fs.appendFileSync(path.join(DATA_DIR, 'running-stops.jsonl'), `${JSON.stringify(line)}\n`);
}

function warningText(entry: RunningEntry, stopAt: number): string {
  const when = `at ${at(stopAt)}, in ${WARNING_MS / 1000} seconds`;
  if (entry.kind === 'playground run') {
    return (
      `The operator is stopping playground run ${entry.id}: it is stopped ${when}, if it is still going. What it has ` +
      'saved in /out by then comes back, marked "stopped: operator hold". If its script freezes the runner, the run ' +
      `can be removed up to ${FINISH_S / 60} minutes later and its files are lost.`
    );
  }
  return (
    `The operator is stopping the job in this conversation (${entry.id}): ${when}, the conversation is stopped if it ` +
    'is still working, with any helper or background command it has running, and started again. Start nothing long. ' +
    "Before then, save what you have in hand. Don't start the job again until the operator says so."
  );
}

/** Stop the conversation's container at `stopAt` and wait until it is gone; a fresh one starts with the note. */
async function stopConversation(session: Session, stopAt: number): Promise<string> {
  await sleep(stopAt - Date.now());
  // Between a helper's end and the seat's turn on its result, a seat looks idle for an instant.
  if (!(await isSeatWorking(session))) {
    await sleep(2000);
    if (!isContainerRunning(session.id)) return 'container was down';
    if (!(await isSeatWorking(session))) return 'was not working';
  }
  const container = getContainerStartedAtMs(session.id);
  await restartAgentGroupContainers(session.agent_group_id, 'stopped by the operator', STOPPED_NOTE, session.id);
  while (getContainerStartedAtMs(session.id) === container) await sleep(200);
  return 'stopped';
}

/** Warn one working entry and stop it 5 minutes later. Returns once it is warned. */
async function stopEntry(id: string, by: string): Promise<{ what: string; stop_at: string }> {
  const entry = (await listRunning()).running.find((e) => e.id === id);
  const due = stops.get(id);
  if (due) throw new Error(`${id} already has its stop time, ${at(due)}. Nothing has changed.`);
  if (!entry) throw new Error(`${id} is not on the list of what is running (\`ncl running show\`).`);
  if (entry.state === 'idle') throw new Error(`${id} is idle: it has no job to stop.`);

  const askedAt = Date.now();
  const stopAt = askedAt + WARNING_MS;
  stops.set(id, stopAt);
  const run = playgroundRuns.get(id);
  const { kind, seat, conversation } = entry;
  const asked = { by, id, kind, seat, conversation, asked_at: iso(askedAt), stop_at: iso(stopAt) };
  let session: Session;
  try {
    record({ event: 'asked', ...asked });
    session = (await getSession(run?.sessionId ?? id))!;
    await notifyAgent(session, warningText(entry, stopAt));
  } catch (err) {
    stops.delete(id);
    throw err;
  }
  if (run) run.stopAt = stopAt;
  const ended = run
    ? run.result.then((r) => (r.held || r.removed_at_hold ? 'stopped' : 'ended by itself'))
    : stopConversation(session, stopAt);
  void ended
    .catch((err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`)
    .then((event) => {
      // A run's id never comes back, and it stays listed while its result is sent.
      if (!run) stops.delete(id);
      record({ event, ...asked, ended_at: iso(Date.now()) });
    });
  return { what: `${seat}'s ${kind} ${id}`, stop_at: iso(stopAt) };
}

/** One line of the request file. The skill's `resources/stop-request.example.jsonl` is the shape both sides test. */
interface StopRequest {
  /** When the owner confirmed it. */
  time: string;
  id: string;
  kind: string;
  seat: string;
  /** Who confirmed it, as Tailscale names them. */
  login: string;
}

function parseRequest(line: string): StopRequest | null {
  try {
    const request = JSON.parse(line) as StopRequest;
    // A time still to come would be good again after the next host start.
    return request.login && Date.parse(request.time) <= Date.now() ? request : null;
  } catch {
    return null;
  }
}

/** The request file, empty until the board's first request makes it. */
function readRequests(file: string): Buffer {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return Buffer.alloc(0);
  }
}

async function takeRequest({ id, login }: StopRequest): Promise<string> {
  try {
    const { stop_at } = await stopEntry(id, `board (${login})`);
    return `acted on, stops at ${stop_at}`;
  } catch (err) {
    return `refused: ${err instanceof Error ? err.message : String(err)}`;
  }
}

onHostStart(() => {
  const file = envValue('RUNNING_STOP_REQUESTS');
  if (!file) return;
  let since = Date.now();
  const isOld = ({ time }: StopRequest) => Date.parse(time) < Math.max(since, Date.now() - REQUEST_MAX_AGE_MS);
  /** How many bytes of the file are dealt with. */
  let done = 0;
  let atStart = true;
  const poll = async () => {
    try {
      const bytes = readRequests(file);
      requestsReadAt = iso(Date.now());
      if (bytes.length < done) {
        since = Date.now();
        done = 0;
        atStart = true;
      }
      let skipped = 0;
      for (let end = bytes.indexOf('\n', done); end !== -1; end = bytes.indexOf('\n', done)) {
        const line = bytes.toString('utf8', done, end);
        done = end + 1;
        const request = parseRequest(line);
        if (!request) log.info('Stop request', { outcome: 'bad', line });
        else if (!isOld(request)) log.info('Stop request', { outcome: await takeRequest(request), line });
        else if (atStart) skipped += 1;
        else log.info('Stop request', { outcome: 'too old', line });
      }
      if (atStart) log.info('Taking stop requests', { file, skipped });
      atStart = false;
    } catch (err) {
      log.warn('Could not read the stop requests', { err });
    }
    setTimeout(() => void poll(), REQUESTS_EVERY_MS).unref();
  };
  void poll();
});

register({
  name: 'running-show',
  access: 'open',
  hostOnly: true,
  description:
    'What is running now: each playground run (seat, id, start, time limit, CPU or GPU) and each conversation ' +
    `whose container is up, working or idle. ${NOTE} The host writes the same list to data/running.json every ` +
    `${LIST_EVERY_MS / 1000} seconds, with the time it was written. Operator-only.`,
  parseArgs: () => ({}),
  handler: listRunning,
  formatHuman: ({ running }) =>
    [
      ...running.map((e) => {
        const what =
          e.conversation ?? `${e.device}, started ${at(Date.parse(e.started_at!))}, limit ${e.time_limit_s} s`;
        const stop = e.stop_at ? `, stops at ${at(Date.parse(e.stop_at))}` : '';
        return `${e.state}  ${e.seat}  ${e.kind} ${e.id}  ${what}${stop}`;
      }),
      NOTE,
    ].join('\n'),
});

register({
  name: 'running-stop',
  access: 'open',
  hostOnly: true,
  description:
    'Stop one working entry of `ncl running show` 5 minutes from now: ncl running stop <id> --by <who asks>. ' +
    'The conversation, or the one that started the run, is told the time. A run comes back with what it has saved, ' +
    'marked "stopped: operator hold". A conversation is stopped with everything it has running, if it is still ' +
    "working then, and starts again with a note not to go on until the operator says so. A stop can't be called " +
    'off, and a host restart before the time drops the stop of a conversation. Who asked, when, and how it ended ' +
    'are added to data/running-stops.jsonl. Operator-only.',
  parseArgs: ({ id, by }) => {
    if (typeof id !== 'string') throw new Error('Name one entry: ncl running stop <id> --by <who asks>');
    if (typeof by !== 'string') throw new Error('--by is required: who asks for the stop');
    return { id, by };
  },
  handler: ({ id, by }) => stopEntry(id, by),
  formatHuman: ({ what, stop_at }) => `${what} is warned, and is stopped at ${at(Date.parse(stop_at))}.`,
});
