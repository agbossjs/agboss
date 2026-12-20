/**
 * Which execution duties one `createApp` instance runs (#1614, ADR-0045). A runtime option of the
 * instance (`CreateAppOptions.role`), never of the attested build: the same artifact runs as an
 * ingress front, an API pod and a worker pool, and the role changes neither `configHash` nor a
 * `ResumeSnapshot`.
 */
export enum ExecutionRole {
  /** Every duty: foreground `execute` / `resume`, the background loops and the root queue claims (the default). */
  All = "all",
  /** Takes work in and runs none: `enqueue` / `enqueueResume`, no lease, no background loop, no liveness row. */
  Ingress = "ingress",
  /** Foreground `execute` / `resume` and `enqueue` / `enqueueResume`; no background claimer, sweep or timer. */
  Api = "api",
  /** The background duties: the sweep, the pause timers, the child and root claims. */
  Worker = "worker",
}

/** The role an instance runs when it names none. */
export const DEFAULT_EXECUTION_ROLE: ExecutionRole = ExecutionRole.All;

/** Whether the role runs the background loops (the recovery sweep, the pause timers, the claimers). */
export const runsBackground = (role: ExecutionRole): boolean =>
  role === ExecutionRole.All || role === ExecutionRole.Worker;

/** Whether the role runs an execution in the process (`execute`, `resume`). */
export const runsForeground = (role: ExecutionRole): boolean => role !== ExecutionRole.Ingress;

/** Whether the role's instance beats a liveness row, and whether it counts as a worker in it. */
export const beatsLiveness = (role: ExecutionRole | undefined): boolean =>
  role !== ExecutionRole.Ingress;
