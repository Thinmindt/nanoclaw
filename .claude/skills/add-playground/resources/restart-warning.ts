/**
 * A planned restart: the warning that goes out five minutes ahead, the hold it puts on new playground
 * runs, and when it is clear to restart. `ncl restart warn` and `ncl restart end` drive it.
 *
 * What a restart costs decides who is warned. A OneCLI gateway restart stops every seat, so each
 * working seat is told. A NanoClaw host restart leaves the seats running and loses only the
 * playground runs in progress. A run's warning is the stop time in its hold file, either way.
 *
 * The hold lives in this process's memory, so a host restart lifts it.
 */
import { TIMEZONE } from './config.js';
import { log } from './log.js';
import { formatLocalStamp } from './timezone.js';
import type { Session } from './types.js';

/** From a warning to the restart, or to the stop of one entry (`ncl running stop`). */
export const WARNING_MS = 300_000;
/** From the warning to the hold's own end, so one nobody ends can't block runs for good. */
const HOLD_MS = 1_800_000;
const POLL_MS = 2000;

export type RestartKind = 'gateway' | 'host';
export const RESTARTS: Record<RestartKind, string> = { gateway: 'OneCLI gateway', host: 'NanoClaw host' };

/** One session of a seat. */
export interface Seat {
  name: string;
  session: Session;
}

/** The seats as the warning needs them: which are working now, and a way to tell one something. */
export interface Seats {
  working(): Promise<Seat[]>;
  tell(seat: Seat, text: string): Promise<void>;
}

interface RestartHold {
  kind: RestartKind;
  reason: string;
  /** When the restart is due, and when a playground run still going is stopped. */
  stopAt: number;
  endsAt: number;
  /** By session id. */
  warned: Map<string, Seat>;
}

export interface PlaygroundRun {
  seat: string;
  /** The conversation that started it, which gets its result. */
  sessionId: string;
  startedAt: number;
  timeoutS: number;
  gpu: boolean;
  /** Its hold file has a stop time. */
  warned: boolean;
  /** When the operator's stop of this one run is due (`ncl running stop`). */
  stopAt?: number;
  /** How it ended, once it has. */
  result: Promise<{ held: boolean; removed_at_hold?: boolean }>;
}

/** Playground runs by id, from their start until their result has been sent to the seat. */
export const playgroundRuns = new Map<string, PlaygroundRun>();

let latest: RestartHold | null = null;

/** The hold in force now, or null. */
export function restartHold(): RestartHold | null {
  return latest && Date.now() < latest.endsAt ? latest : null;
}

/** A time as a seat is told it. */
export const at = (ms: number) => `${formatLocalStamp(new Date(ms), TIMEZONE)} (${TIMEZONE})`;

/** Why no playground run may start, or null. */
export function restartRefusal(): string | null {
  const hold = restartHold();
  if (!hold) return null;
  return (
    `A restart of the ${RESTARTS[hold.kind]} is planned for ${at(hold.stopAt)}: ${hold.reason}. ` +
    `No playground run starts until it is over, at the latest ${at(hold.endsAt)}.`
  );
}

/** What a working seat is told before a gateway restart, with the time it has left. */
export function warningText(reason: string, stopAt: number, now: number): string {
  const seconds = Math.round((stopAt - now) / 1000);
  return (
    `The OneCLI gateway restarts at ${at(stopAt)}, ${seconds > 0 ? `in ${seconds} seconds` : 'any moment now'}: ` +
    `${reason}. The restart stops you and any helper or background command you have running. Start nothing ` +
    'long. Before then, save what you have in hand, stop each helper and background command that will not ' +
    'finish in time and save what it has written. Messages still reach you until then. No new playground run ' +
    'starts, and one still going is stopped at that time.'
  );
}

/** Clear to restart: every run is gone, and the time is up or the seats are idle. */
export function isClear(now: number, stopAt: number, seatsIdle: boolean, runs: number): boolean {
  return runs === 0 && (seatsIdle || now >= stopAt);
}

export interface WarningReport {
  kind: RestartKind;
  /** Every seat and run seen working from the warning on. */
  working: string[];
  /** Those of them that were warned. */
  warned: string[];
}

const seatNames = (seats: Iterable<Seat>) => [...new Set([...seats].map((s) => s.name))];
const runNames = (runs: [string, PlaygroundRun][]) => runs.map(([id, r]) => `playground run ${id} (${r.seat})`);

/**
 * Warn of a restart and wait until it is clear. A seat that starts work meanwhile is warned when it is
 * seen, with the time left. The hold stays on afterwards, for the restart itself.
 */
export async function warnRestart(kind: RestartKind, reason: string, seats: Seats): Promise<WarningReport> {
  const other = restartHold();
  if (other) {
    throw new Error(
      `A warning for the ${RESTARTS[other.kind]} is already on (${other.reason}), until ${at(other.endsAt)}. ` +
        'If that restart is over or called off, run `ncl restart end` first.',
    );
  }
  const now = Date.now();
  const hold: RestartHold = { kind, reason, stopAt: now + WARNING_MS, endsAt: now + HOLD_MS, warned: new Map() };
  latest = hold;
  const seatsSeen = new Map<string, Seat>();
  const runsSeen = new Map<string, PlaygroundRun>();
  // Between a helper's end and the seat's turn on its result, a seat looks idle for an instant.
  let idleLooks = 0;
  for (;;) {
    const working = kind === 'gateway' ? await seats.working() : [];
    if (restartHold() !== hold) {
      throw new Error('Not clear to restart: the warning was called off, or ran out with work still going.');
    }
    for (const [id, run] of playgroundRuns) runsSeen.set(id, run);
    await Promise.all(
      working.map(async (seat) => {
        const { id } = seat.session;
        seatsSeen.set(id, seat);
        if (hold.warned.has(id)) return;
        // Marked before it is told, so an end that comes meanwhile reaches this seat too.
        hold.warned.set(id, seat);
        try {
          await seats.tell(seat, warningText(reason, hold.stopAt, Date.now()));
        } catch (err) {
          hold.warned.delete(id); // tried again at the next look
          log.warn('Could not warn a seat of the restart', { seat: seat.name, err });
        }
      }),
    );
    idleLooks = working.length === 0 ? idleLooks + 1 : 0;
    const seatsIdle = kind === 'host' || idleLooks >= 2;
    if (isClear(Date.now(), hold.stopAt, seatsIdle, playgroundRuns.size)) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  const runs = [...runsSeen];
  return {
    kind,
    working: [...seatNames(seatsSeen.values()), ...runNames(runs)],
    warned: [...seatNames(hold.warned.values()), ...runNames(runs.filter(([, r]) => r.warned))],
  };
}

/**
 * This host is stopping and must not wait for a warning still going. The warning sees that its hold was
 * replaced and gives up; the copy keeps new playground runs refused until the process ends.
 */
export function stopWaiting(): void {
  if (latest) latest = { ...latest };
}

export interface EndReport {
  told: string[];
  /** Warned, but the message that it is over failed. */
  missed: string[];
}

/**
 * The restart is over or called off: lift the hold and tell the seats that were warned. A playground run
 * that already has its stop time still stops then.
 */
export async function endRestart(seats: Pick<Seats, 'tell'>): Promise<EndReport> {
  if (!latest) throw new Error('There is no restart warning to end.');
  const { reason, warned } = latest;
  latest = null;
  const text =
    `The OneCLI gateway restart you were warned of (${reason}) is over or called off. ` +
    'Work as usual; playground runs can start again.';
  const missed: Seat[] = [];
  await Promise.all(
    [...warned.values()].map(async (seat) => {
      try {
        await seats.tell(seat, text);
      } catch (err) {
        missed.push(seat);
        log.warn('Could not tell a seat that the restart is over', { seat: seat.name, err });
      }
    }),
  );
  return { told: seatNames([...warned.values()].filter((s) => !missed.includes(s))), missed: seatNames(missed) };
}
