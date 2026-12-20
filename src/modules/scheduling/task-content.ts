/** What a task's runs may do: everything, or only what `src/task-scope.ts` allows a read-only run. */
export type TaskScope = 'read-only' | 'full';

/** The effort levels a task may run at, lowest first (`task-effort.ts`). `max` is not one. */
export const TASK_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export type TaskEffort = (typeof TASK_EFFORTS)[number];

export function isTaskEffort(value: unknown): value is TaskEffort {
  return (TASK_EFFORTS as readonly unknown[]).includes(value);
}

export interface TaskContent {
  prompt: string;
  script: string | null;
  originSessionId: string | null;
  scope: TaskScope;
  /** The task's own effort; null runs at the seat's configured effort. */
  effort: TaskEffort | null;
}

/** Decode the storage-neutral task content envelope. */
export function parseTaskContent(raw: string): TaskContent {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      prompt: typeof parsed.prompt === 'string' ? parsed.prompt : '',
      script: typeof parsed.script === 'string' ? parsed.script : null,
      originSessionId: typeof parsed.originSessionId === 'string' ? parsed.originSessionId : null,
      scope: parsed.scope === 'read-only' ? 'read-only' : 'full',
      // Written only by `ncl tasks`, which checks the level; absent on a task set before efforts existed.
      effort: (parsed.effort as TaskEffort | undefined) ?? null,
    };
    // eslint-disable-next-line no-catch-all/no-catch-all -- LEGACY-COMPAT(v1-tasks): plain-string content predating the JSON envelope
  } catch {
    return { prompt: raw, script: null, originSessionId: null, scope: 'full', effort: null };
  }
}
