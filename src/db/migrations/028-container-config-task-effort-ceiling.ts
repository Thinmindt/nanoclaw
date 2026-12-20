import type { Migration } from './index.js';

/**
 * Per-agent-group ceiling on a scheduled task's own effort
 * (`src/modules/scheduling/task-effort.ts`). NULL = xhigh, the highest a task
 * may ask for; no backfill.
 */
export const migration028: Migration = {
  version: 28,
  name: 'container-config-task-effort-ceiling',
  async up(db) {
    await db.exec(`ALTER TABLE container_configs ADD COLUMN task_effort_ceiling TEXT;`);
  },
};
