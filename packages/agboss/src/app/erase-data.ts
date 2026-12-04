import type { Clock } from "../infrastructure/clock.js";
import { dataMapOf, ErasureAction } from "../infrastructure/data-map.js";
import {
  ErasureStatus,
  isErasable,
  type ErasableStore,
  type ErasureJob,
  type ErasureScope,
  type ScopedTree,
} from "../infrastructure/execution-erasure.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import { seconds, type Milliseconds } from "../units/index.js";
import { DurableExecutionStatus, type ExecutionControl } from "./execution-control.js";
import { EMPTY, keptOf, progressOf, reportOf, reported, type Progress } from "./erase-report.js";
import { census, ErasureError, keysOf, scopeOf, treesOf } from "./erase-scope.js";
import {
  EraseStatus,
  type EraseOptions,
  type EraseReport,
  type EraseSelection,
} from "./erase-types.js";
import { targetOf } from "./store-call-bound.js";

/**
 * `app.eraseData` (#1471, ADR-0037), the engine: a durable job on the lease store, then phase 1 — the
 * block (set with the job), the cancel of every live tree and the drain of its undo — and phase 2 —
 * `erased_at` on each tree's fence row, then each store's data map actions. Every step is idempotent and
 * the runner is fenced by its job epoch, so a crash is finished by any instance with the same report.
 */

/** What the engine reads and writes. */
export interface EraseSurface {
  readonly leases: ExecutionLeaseRepository;
  /** The stores that hold rows, by the infrastructure's name for them. */
  readonly stores: Readonly<Record<string, object>>;
  readonly control: ExecutionControl | undefined;
  readonly clock: Pick<Clock, "now" | "sleep">;
  readonly newJobId: () => string;
}

const RUNNER_LEASE: Milliseconds = seconds(60);
const DEFAULT_DRAIN: Milliseconds = seconds(30);
const POLL: Milliseconds = seconds(1);
const TERMINAL = new Set<DurableExecutionStatus>([
  DurableExecutionStatus.NotStarted,
  DurableExecutionStatus.Finished,
  DurableExecutionStatus.Failed,
  DurableExecutionStatus.Cancelled,
  DurableExecutionStatus.Stopped,
]);

/** The stores a request erases through; one that must erase and cannot fails the request before anything changes. */
function erasablesOf(surface: EraseSurface): readonly (readonly [string, ErasableStore])[] {
  const found: (readonly [string, ErasableStore])[] = [];
  for (const [name, store] of Object.entries(surface.stores)) {
    const target = targetOf(store);
    if (isErasable(target)) {
      found.push([name, target]);
      continue;
    }
    const map = dataMapOf(target.constructor);
    const acts = Object.values(map?.collections ?? {}).some(
      (c) => c.erasure !== ErasureAction.Keep,
    );
    if (acts)
      throw new ErasureError(
        `the ${name} store (${target.constructor.name}) holds personal data and cannot erase it: it has no eraseData`,
      );
  }
  return found;
}

/** Phase 1 for one tree: its cancel mark and the cancel of its run, wherever it runs. */
async function cancelled(surface: EraseSurface, tree: ScopedTree): Promise<void> {
  const mark = { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId };
  await surface.leases.requestCancel(mark);
  await surface.control?.cancelExecution({
    ...mark,
    threadId: tree.threadId ?? "",
    ownerId: tree.ownerId,
  });
}

/** The roots of the scope that are not over: not finished, failed, cancelled or stopped. */
async function undrained(surface: EraseSurface, scope: ErasureScope): Promise<string[]> {
  const live: string[] = [];
  for await (const page of treesOf(surface.leases, scope))
    for (const tree of page) {
      if (tree.isErased || surface.control === undefined) continue;
      const state = await surface.control.executionStateOf({
        tenantId: tree.tenantId,
        rootExecutionId: tree.rootExecutionId,
        threadId: tree.threadId ?? "",
      });
      if (!TERMINAL.has(state.status)) live.push(tree.rootExecutionId);
    }
  return live;
}

/** Phase 1: every live tree cancelled, then the wait for the undos; the roots still undone when `timeout` passes. */
async function drained(
  surface: EraseSurface,
  scope: ErasureScope,
  timeout: Milliseconds,
): Promise<{ readonly cancelled: number; readonly left: readonly string[] }> {
  let count = 0;
  for await (const page of treesOf(surface.leases, scope))
    for (const tree of page) {
      if (tree.isErased) continue;
      await cancelled(surface, tree);
      count += 1;
    }
  const deadline = surface.clock.now().getTime() + timeout;
  let left = await undrained(surface, scope);
  while (left.length > 0 && surface.clock.now().getTime() < deadline) {
    await surface.clock.sleep(POLL);
    left = await undrained(surface, scope);
  }
  return { cancelled: count, left };
}

async function save(
  surface: EraseSurface,
  job: ErasureJob,
  status: ErasureStatus,
  progress: Progress,
): Promise<void> {
  const saved = await surface.leases.saveErasureState(
    job,
    { status, state: JSON.stringify(progress) },
    RUNNER_LEASE,
  );
  if (!saved)
    throw new ErasureError("another instance took this erasure over: call it again for its report");
}

/** Phase 2: `erased_at` on every tree, then each store's data map, saved after each store. */
async function erasing(
  surface: EraseSurface,
  job: ErasureJob,
  scope: ErasureScope,
  start: Progress,
): Promise<Progress> {
  for await (const page of treesOf(surface.leases, scope))
    for (const tree of page)
      await surface.leases.markErased({
        tenantId: tree.tenantId,
        rootExecutionId: tree.rootExecutionId,
      });
  let progress = start;
  for (const [name, store] of erasablesOf(surface)) {
    if (name in progress.stores) continue;
    const done = await store.eraseData({ scope, keys: () => keysOf(surface.leases, scope) });
    progress = { ...progress, stores: { ...progress.stores, [name]: reportOf(done) } };
    await save(surface, job, ErasureStatus.Erasing, progress);
  }
  return progress;
}

/** Phase 1 of a job still blocked: the cancels and the drain; `stuck` when an undo has not drained and `abandonUndo` was not given. */
async function draining(
  surface: EraseSurface,
  job: ErasureJob,
  at: { readonly scope: ErasureScope; readonly options: EraseOptions; readonly from: Progress },
): Promise<{ readonly progress: Progress; readonly stuck: boolean }> {
  if (job.status !== ErasureStatus.Blocked) return { progress: at.from, stuck: false };
  const drain = await drained(surface, at.scope, at.options.undoDrainTimeout ?? DEFAULT_DRAIN);
  const progress = { ...at.from, cancelled: drain.cancelled, unfinishedUndo: drain.left };
  const stuck = drain.left.length > 0 && at.options.abandonUndo !== true;
  await save(surface, job, stuck ? ErasureStatus.Blocked : ErasureStatus.Erasing, progress);
  return { progress, stuck };
}

/** The request as a durable job: opened (or found), run by this instance if it can take the job. */
export async function eraseDataIn(
  surface: EraseSurface,
  selection: EraseSelection,
  options: EraseOptions = {},
): Promise<EraseReport> {
  const scope = scopeOf(selection);
  const kept = keptOf(surface);
  if (options.dryRun === true) {
    const found = await census(surface.leases, scope);
    return reported(
      scope,
      { jobId: "", status: EraseStatus.DryRun },
      { progress: EMPTY, census: found, kept },
    );
  }
  erasablesOf(surface);
  const opened = await surface.leases.openErasure({
    jobId: surface.newJobId(),
    selector: scope,
    options: JSON.stringify({ abandonUndo: options.abandonUndo === true }),
  });
  const found = await census(surface.leases, scope);
  const from = progressOf(opened.state);
  const job = await surface.leases.claimErasure(opened.jobId, RUNNER_LEASE);
  if (job === undefined)
    return reported(
      scope,
      { jobId: opened.jobId, status: EraseStatus.Running },
      { progress: from, census: found, kept },
    );
  const blocked = await draining(surface, job, { scope, options, from: progressOf(job.state) });
  if (blocked.stuck)
    return reported(
      scope,
      { jobId: job.jobId, status: EraseStatus.BlockedByUndo },
      { progress: blocked.progress, census: found, kept },
    );
  let { progress } = blocked;
  progress = await erasing(surface, job, scope, progress);
  const report = reported(
    scope,
    { jobId: job.jobId, status: EraseStatus.Completed },
    { progress, census: found, kept },
  );
  if (!(await surface.leases.finishErasure(job, JSON.stringify(report))))
    throw new ErasureError("another instance took this erasure over: call it again for its report");
  return report;
}
