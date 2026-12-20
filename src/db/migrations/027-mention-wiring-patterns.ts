import type { Migration } from './index.js';

/**
 * A mention wiring's engage_pattern became its broadcast word (the router
 * wakes it on a match). Before that the column was ignored on mention modes,
 * and a wiring moved there from pattern mode kept its old value, often ".",
 * which would now wake it on every post. Clear them all; each broadcast word
 * is set afterwards, on purpose.
 */
export const migration027: Migration = {
  version: 27,
  name: 'mention-wiring-patterns',
  async up(db) {
    await db.exec(
      `UPDATE messaging_group_agents SET engage_pattern = NULL WHERE engage_mode IN ('mention', 'mention-sticky')`,
    );
  },
};
