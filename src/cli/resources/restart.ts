/**
 * `ncl restart warn` and `ncl restart end`: the warning before a planned restart of the OneCLI gateway or
 * the NanoClaw host. Installed by the add-playground skill, operator-only. The rules are in
 * `src/restart-warning.ts`; this file finds the working seats and writes to them.
 */
import { isContainerRunning } from '../../container-runner.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getActiveSessions } from '../../db/sessions.js';
import { onHostShutdown } from '../../host-lifecycle.js';
import { log } from '../../log.js';
import { notifyAgent } from '../../modules/approvals/index.js';
import {
  endRestart,
  RESTARTS,
  type RestartKind,
  type Seat,
  type Seats,
  stopWaiting,
  warnRestart,
} from '../../restart-warning.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { register } from '../registry.js';

/**
 * A seat is working while its container claims a message, from picking it up to answering it, or its
 * runner counts something running without one: a helper or a background command left going after the
 * answer, or the turn that follows when it ends. A runner that keeps no count shows only its claims.
 */
export async function isSeatWorking(session: Session): Promise<boolean> {
  if (!isContainerRunning(session.id)) return false;
  try {
    const working = await withExistingMailboxSession(
      session.agent_group_id,
      session.id,
      (mailbox) => mailbox.getProcessingClaims().length > 0 || mailbox.getRunningWork() > 0,
    );
    return !!working;
  } catch (err) {
    log.warn('Could not read whether a seat is working; taking it as working', { sessionId: session.id, err });
    return true;
  }
}

const seats: Seats = {
  working: async () => {
    const working: Seat[] = [];
    for (const session of await getActiveSessions()) {
      if (!(await isSeatWorking(session))) continue;
      const group = await getAgentGroup(session.agent_group_id);
      working.push({ name: group!.name, session });
    }
    return working;
  },
  // From the host straight into the seat's own session: no agent-to-agent line, so no approval card.
  tell: ({ session }, text) => notifyAgent(session, text),
};

// The ncl server waits for every open call as the host stops, and a warning can be open for minutes.
onHostShutdown(stopWaiting);

const list = (names: string[]) => names.join(', ') || 'none';

register({
  name: 'restart-warn',
  access: 'open',
  hostOnly: true,
  description:
    'Warn of a planned restart 5 minutes ahead and wait until it is clear. --for gateway (OneCLI: every ' +
    'working seat is told, one that answered but left a helper or a background command running included, ' +
    'and every playground run gets a stop time) or --for host (NanoClaw: playground runs only) ' +
    '--reason "<why, in a few words; the seats read it>". No new playground run starts from then on. ' +
    'Returns when it is clear to restart, with who was working and who was warned: sooner than 5 minutes ' +
    'if nothing is working, up to about 3 minutes later while runs send their results. Exits 1 if ' +
    'it is not clear. Run `ncl restart end` after the restart, or to call it off; a host restart ends the ' +
    'warning by itself, and so do 30 minutes. Operator-only.',
  parseArgs: (raw) => {
    const { for: kind, reason } = raw;
    if (kind !== 'gateway' && kind !== 'host') throw new Error('--for must be gateway or host');
    if (typeof reason !== 'string') throw new Error('--reason is required: the seats read it');
    return { kind: kind as RestartKind, reason };
  },
  handler: ({ kind, reason }) => warnRestart(kind, reason, seats),
  formatHuman: (r) =>
    `Clear to restart the ${RESTARTS[r.kind]}.\nWorking: ${list(r.working)}\nWarned: ${list(r.warned)}`,
});

register({
  name: 'restart-end',
  access: 'open',
  hostOnly: true,
  description:
    'The planned restart is over, or called off: playground runs may start again, and the seats that were ' +
    'warned are told. A playground run already given its stop time still stops then. Operator-only.',
  parseArgs: () => ({}),
  handler: () => endRestart(seats),
  formatHuman: ({ told, missed }) =>
    `The restart warning is off.\nTold: ${list(told)}\nCould not tell: ${list(missed)}`,
});
