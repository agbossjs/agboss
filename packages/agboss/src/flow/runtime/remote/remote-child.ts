import { LedgerState, ledgerMarkOf } from "../../../finops/ledger-mark.js";
import type { BaseCheckpointSaver } from "../../../langchain-adapter/checkpoints.js";
import { interrupt } from "../../../langchain-adapter/graph.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import { ExecutionRecordStatus } from "../../../infrastructure/execution-record.repository.js";
import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../../../infrastructure/clock.js";
import type { BuildRef } from "../../../turns/index.js";
import type { RateLimitRepository } from "../../../infrastructure/rate-limit.repository.js";
import { treeKeyOf } from "../../../infrastructure/in-memory-database.js";
import { seconds, type Milliseconds } from "../../../units/index.js";
import { ChildPlacement } from "../../child-placement.js";
import type { ExecutionGraph } from "../build.js";
import { resumeMapOf, type ChildWaiting } from "../child-own-thread.js";
import { asRootRun, atLeafCheckpoint, isExecutionState, rootConfigOf } from "../child-thread.js";
import type { ExecutionStateType } from "../state.js";
import type { BudgetMeter } from "../../../budgets/execution-budgets.js";
import type { RemoteChildRun } from "./remote-child-run.js";
import { lostToClaim, savedChild } from "./remote-claim.js";
import { remoteChildSignals } from "./remote-child-signals.js";
import { remoteFailureOf } from "./remote-failure.js";

/**
 * A child on any instance, as its parent's step sees it (#333 PR 2, PR 4, S6, S9): the parent's
 * node queues the child (`ChildExecutionQueueRepository`, once — a re-entry finds its row) and
 * waits inside its step until the row settles, temporarily yielding the root's lease in
 * `ExecutionLeaseRepository` while waiting and re-acquiring it before continuing. When the child
 * rests at a pause (`ExecutionRecordStatus.Paused`), the parent's node interrupts with
 * `{ waitingForChild: { …, remote: true } }`, and on `app.resume` forwards the child's resume map
 * through the queue so any instance continues the child on `<parentThreadId>/child/<id>`.
 */

/**
 * What a parent's node queues and waits with: the instance's queue and clock, where the slots of a
 * tree that can launch on any instance are kept (#333 PR 3), and how the pass yields its lease (#333 PR 4).
 */
export interface RemoteChildren {
  readonly queue: ChildExecutionQueueRepository;
  readonly rateLimits: RateLimitRepository;
  readonly clock: Clock;
  /** This instance's `ApplicationContext.instanceId`: what an `OtherWorker` child excludes (#1286). */
  readonly instanceId: string;
  /** `@Application({ defaults: { workflows: { placement } } })`; absent = `CurrentProcess` (#1286). */
  readonly defaultPlacement?: ChildPlacement | undefined;
  /**
   * How long an `OtherWorker` child may wait for a worker other than this instance to claim it
   * before its parent fails with `StepError.ChildWorkerUnavailable` (#1286, D9).
   */
  readonly claimTimeout: Milliseconds;
  /**
   * The build of the instance that queues (#1465, ADR-0043): named on each row it queues, so a claim by another build
   * takes it only when that build may continue it. Absent (or `undefined` before the build registers): the row names none.
   */
  readonly build?: (() => BuildRef | undefined) | undefined;
  /** Called once a row is queued: the snapshot of that build is stored, or saved again (#1614). */
  readonly keepSnapshot?: (() => Promise<void>) | undefined;
  /** Yields the holder's lease in `ExecutionLeaseRepository` while waiting for remote children (#333 PR 4). */
  readonly yieldWhile?: (<T>(wait: () => Promise<T>) => Promise<T>) | undefined;
}

/** How often a waiting parent reads its child's row (another process gives no hint). */
const RECHECK_EVERY: Milliseconds = seconds(1);

/** One child the parent's node launches on any instance. */
export interface RemoteChildSite {
  readonly children: RemoteChildren;
  readonly checkpointer: BaseCheckpointSaver;
  readonly tenantId: string;
  readonly executionId: string;
  readonly rootExecutionId: string;
  readonly parentExecutionId: string;
  /** The application's workflow whose tree it is (the root's). */
  readonly rootWorkflow: string;
  /** The workflow that holds the launching node (the root's, for a direct child of it). */
  readonly parentWorkflow: string;
  /** The child workflow's name. */
  readonly workflow: string;
  readonly depth: number;
  /** The parent's node of the child: its compiled graph is registered on it. */
  readonly node: string;
  readonly isRecursive: boolean;
  /** Where the child runs (#1286): decides who may claim its row. */
  readonly placement: ChildPlacement;
  readonly run: RemoteChildRun;
  /** The parent's step's signal: ends the wait. */
  readonly signal: AbortSignal;
}

/** How a remote child ended, as the parent's step continues it. */
export interface RemoteChildEnd {
  readonly state?: ExecutionStateType;
  readonly error?: unknown;
  readonly failed: boolean;
  /** Whether this pass announces the end (#562): only a failure it saw happen. */
  readonly announces: boolean;
}

const isSettled = (row: QueuedChildExecution): boolean =>
  row.status === ExecutionRecordStatus.Answered ||
  row.status === ExecutionRecordStatus.Failed ||
  row.status === ExecutionRecordStatus.Paused;

class RemoteChildLostError extends Error {
  override name = "RemoteChildLostError";
}

/** The child's row, and whether this pass saw it before it settled — it queued it, or found it unsettled (#562). */
interface SeenRow {
  readonly row: QueuedChildExecution;
  readonly isSeen: boolean;
}

/** The child's row: queued now unless it is there (a re-entry after a pause or a crash). */
async function queuedRow(
  site: RemoteChildSite,
): Promise<{ readonly row: QueuedChildExecution | undefined; readonly isQueuedHere: boolean }> {
  const { queue } = site.children;
  const found = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
  if (found !== undefined) return { row: found, isQueuedHere: false };
  const isQueuedHere = await savedChild(site, site.run);
  remoteChildSignals.queued();
  const row = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
  return { row, isQueuedHere };
}

/** Until the child's row settles; a `Running` row whose worker lost its lease is reclaimed (#333 PR 4). */
async function endedRow(
  site: RemoteChildSite,
  initial: QueuedChildExecution | undefined,
): Promise<QueuedChildExecution> {
  const { queue, clock } = site.children;
  const key = treeKeyOf(site.tenantId, site.executionId);
  let row = initial;
  for (;;) {
    site.signal.throwIfAborted();
    if (row === undefined)
      throw new RemoteChildLostError(`child execution ${site.executionId} is no longer queued`);
    if (isSettled(row)) return row;
    if (await lostToClaim(site, row)) {
      row = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
      continue;
    }
    if (row.status === ExecutionRecordStatus.Running) remoteChildSignals.running(row);
    const watch = remoteChildSignals.watchEnd(key);
    try {
      row = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
      if (row !== undefined && isSettled(row)) return row;
      if (row?.status === ExecutionRecordStatus.Running) remoteChildSignals.running(row);
      await clock.sleep(RECHECK_EVERY, AbortSignal.any([watch.signal, site.signal]));
      row = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
    } finally {
      watch.close();
    }
  }
}

/** Queues the child if absent and awaits its pass while yielding the parent's lease (#333 PR 4). */
async function waitedRow(site: RemoteChildSite, isRequeued: boolean): Promise<SeenRow> {
  const { row: initial, isQueuedHere } = await queuedRow(site);
  // settled before this pass looked, by a row it did not queue: an end it only reads (#562)
  if (initial !== undefined && isSettled(initial))
    return { row: initial, isSeen: isQueuedHere || isRequeued };
  const wait = (): Promise<QueuedChildExecution> => endedRow(site, initial);
  const yieldWhile = site.children.yieldWhile;
  const row = await (yieldWhile === undefined ? wait() : yieldWhile(wait));
  return { row, isSeen: true };
}

const waitingOf = (site: RemoteChildSite): ChildWaiting => ({
  waitingForChild: {
    executionId: site.executionId,
    thread: site.run.thread,
    node: site.node,
    isRecursive: site.isRecursive,
    remote: true,
  },
});

/** Whether `thread` currently waits at an interrupt that `resume` answers. */
async function hasOpenInterrupt(
  graph: ExecutionGraph,
  config: RunnableConfig,
  thread: string,
  resume: Readonly<Record<string, string>>,
): Promise<boolean> {
  const at = await atLeafCheckpoint(graph.checkpointer, rootConfigOf(config, thread));
  const snapshot = await asRootRun(() => graph.getState(at));
  return snapshot.tasks.some((task) =>
    task.interrupts.some((each) => each.id !== undefined && each.id in resume),
  );
}

/** Continues the child across passes: interrupts on `Paused`, re-queues with `resume` on `app.resume`. */
async function settledRow(
  graph: ExecutionGraph,
  config: RunnableConfig,
  site: RemoteChildSite,
): Promise<SeenRow> {
  let isRequeued = false;
  for (;;) {
    const seen = await waitedRow(site, isRequeued);
    if (seen.row.status !== ExecutionRecordStatus.Paused) return seen;
    const answer: unknown = interrupt(waitingOf(site));
    const resume = resumeMapOf(answer);
    if (await hasOpenInterrupt(graph, config, site.run.thread, resume)) {
      isRequeued = await savedChild(site, { ...site.run, resume });
      if (isRequeued) remoteChildSignals.queued();
    }
  }
}

/** The child's last state on its own thread. */
async function lastStateOf(
  graph: ExecutionGraph,
  config: RunnableConfig,
  thread: string,
): Promise<ExecutionStateType | undefined> {
  // its leaf checkpoint, never the greatest id (#661, `child-thread.ts`)
  const at = await atLeafCheckpoint(graph.checkpointer, rootConfigOf(config, thread));
  const snapshot = await asRootRun(() => graph.getState(at));
  return isExecutionState(snapshot.values) ? snapshot.values : undefined;
}

/**
 * The child's state with its own calls marked as in the ledger (#333 PR 3): the worker recorded
 * them as they were made, so its parent's pass counts them and never writes them again — one its
 * pass wrote under an id keeps its mark (counted by that id, #727), the others are recorded
 * elsewhere (counted by what they are, #685).
 */
export const recordedElsewhere = <TState extends Pick<ExecutionStateType, "usage">>(
  state: TState,
  inheritedUsage: number,
): TState => ({
  ...state,
  usage: state.usage.map((record, index) =>
    index < inheritedUsage || ledgerMarkOf(record) !== undefined
      ? record
      : { ...record, ledger: { state: LedgerState.RecordedElsewhere } },
  ),
});

/**
 * The child queued for any instance and awaited: its end as its parent continues it. Its spend is
 * in the ledger already (its worker wrote it as it was made): the parent's pass takes it in with a
 * read of the counters before its state shows it, so it counts once (#685).
 */
export async function remoteChildEndOf(
  graph: ExecutionGraph,
  config: RunnableConfig,
  site: RemoteChildSite,
  budgets: Pick<BudgetMeter, "takeRecordedElsewhere" | "settled"> | undefined,
): Promise<RemoteChildEnd> {
  // queued only once the tree's spend so far is in the ledger: the child's worker reads it (#732)
  await budgets?.settled();
  const { row, isSeen } = await settledRow(graph, config, site);
  const last = await lastStateOf(graph, config, site.run.thread);
  const inherited = site.run.initial.child.inheritedUsage;
  const state = last === undefined ? {} : { state: recordedElsewhere(last, inherited) };
  await budgets?.takeRecordedElsewhere(state.state?.usage ?? []);
  // its finish is announced by the worker that completed its row, never here (#562)
  if (row.status === ExecutionRecordStatus.Answered)
    return { ...state, failed: false, announces: false };
  const error = remoteFailureOf(row.failure);
  return { error, ...state, failed: true, announces: isSeen };
}
