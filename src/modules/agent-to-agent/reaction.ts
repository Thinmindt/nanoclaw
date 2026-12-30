/**
 * One agent's reaction to a message between it and another agent. The runner's add_reaction writes it and the
 * receiving runner renders it as one line (container/agent-runner/src/formatter.ts).
 */
import { Undeliverable } from '../../delivery.js';

export interface Reaction {
  operation: 'reaction';
  messageId: string;
  emoji: string;
}

const EMOJI_NAME = /^[a-z0-9_+-]{1,64}$/;

/**
 * The id of a message between agents: the one its inbox copy got (`a2a-`, agent-route.ts), or the sender's own row id
 * (`msg-`, the runner) for a message the host recorded without one, such as one that waited for approval.
 */
const MESSAGE_ID = /^(a2a|msg)-\d{13}-[a-z0-9]{0,6}$/;

const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);

/** Null for any other message. A malformed reaction throws Undeliverable: its sender is told, and no retry follows. */
export function parseReaction(content: string): Reaction | null {
  const { operation, messageId, emoji, ...rest } = JSON.parse(content);
  if (operation !== 'reaction') return null;
  if (!matches(emoji, EMOJI_NAME)) {
    throw new Undeliverable('a reaction to an agent takes an emoji name, such as white_check_mark');
  }
  if (!matches(messageId, MESSAGE_ID)) throw new Undeliverable('the reaction names no message between agents');
  if (Object.keys(rest).length > 0) throw new Undeliverable('a reaction to an agent carries only its emoji');
  return { operation, messageId, emoji };
}
