import type { BaseCheckpointSaver } from "../../../langchain-adapter/checkpoints.js";
import { interrupt, isGraphInterrupt } from "../../../langchain-adapter/graph.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import { ExecutionRecordStatus } from "../../../infrastructure/execution-record.repository.js";
import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../../../infrastructure/clock.js";
import type { BuildRef } from "../../../turns/index.js";
import type { RateLimitRepository } from "../../../infrastructure/rate-limit.repository.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import { treeKeyOf } from "../../../infrastructure/in-memory-database.js";
import { seconds, type Milliseconds } from "../../../units/index.js";
import { ChildPlacement } from "../../child-placement.js";
import type { ExecutionGraph } from "../build.js";
import { answersThread, resumeMapOf } from "../answered-interrupts.js";
import type { ChildWaiting } from "../child-own-thread.js";
import type { PausedExecutionRepository } from "../../../infrastructure/paused-execution.repository.js";
import type { ExecutionStateType } from "../state.js";
import type { BudgetMeter } from "../../../budgets/execution-budgets.js";
import type { RemoteChildRun } from "./remote-child-run.js";
import { assertNotResting, lostToClaim, savedChild } from "./remote-claim.js";
import { remoteChildSignals } from "./remote-child-signals.js";
import { remoteFailureOf } from "./remote-failure.js";
import { ChildOffers, type ChildTree } from "./child-tree.js";
import type { SettleChildren } from "./children-settling.js";
import { givenUpEnd, isGivenUp } from "../given-up.js";
import { lastStateOf, recordedElsewhere } from "./remote-state.js";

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
  /** What a child of the tree adds to its `entryKey` (#1665): the build and the profile the tree is pinned to; "" for none. */
  readonly pinOf?: ((tree: ExecutionTree) => Promise<string>) | undefined;
  /** What a waiting parent, or one whose child failed, asks of the tree (#1859, #1861); absent outside an application's instance. */
  readonly tree?: ChildTree | undefined;
  /** Waits for the children that may still complete an effect (#1850); absent outside an application's instance. */
  readonly settled?: SettleChildren | undefined;
  /** Called once a row is queued: the snapshot of that build is stored, or saved again (#1614). It never rejects: a failure is logged. */
  readonly keepSnapshot?: ((child: QueuedChildExecution) => Promise<void>) | undefined;
  /** Yields the holder's lease in `ExecutionLeaseRepository` while waiting for remote children (#333 PR 4). */
  readonly yieldWhile?: (<T>(wait: () => Promise<T>) => Promise<T>) | undefined;
  /** What lets no step of the waiting pass start any more: its tree's `AfterStep` pause or stop (#1882). */
  readonly stoppedAfterStep?: (() => Error | undefined) | undefined;
  /** Whether no worker runs the claimed child (#1882); a worker that was lost is told of by it. */
  readonly isIdle: (row: QueuedChildExecution) => Promise<boolean>;
}

/** How often a waiting parent reads its child's row (another process gives no hint). */
const RECHECK_EVERY: Milliseconds = seconds(1);

/** One child the parent's node launches on any instance. */
export interface RemoteChildSite {
  readonly children: RemoteChildren;
  readonly checkpointer: BaseCheckpointSaver;
  /** The tree's pauses: an answer may name a reassigned one by another id of its chain (#946). */
  readonly pauses?: PausedExecutionRepository | undefined;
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

/**
 * Until the child's row settles; a `Running` row whose worker lost its lease is reclaimed (#333 PR 4), while its tree goes on
 * (#1859, `child-tree.ts`): the pause, the stop or the cancel of the tree is thrown once nobody runs the child.
 */
async function endedRow(
  site: RemoteChildSite,
  initial: QueuedChildExecution | undefined,
): Promise<QueuedChildExecution> {
  const { queue, clock } = site.children;
  const key = treeKeyOf(site.tenantId, site.executionId);
  const offers = new ChildOffers(site.children.tree);
  let row = initial;
  for (;;) {
    site.signal.throwIfAborted();
    if (row === undefined)
      throw new RemoteChildLostError(`child execution ${site.executionId} is no longer queued`);
    if (isSettled(row)) return row;
    await assertNotResting(site, row);
    if (await lostToClaim(site, row)) {
      row = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
      continue;
    }
    const watch = remoteChildSignals.watchEnd(key);
    try {
      row = await queue.findByTenantIdAndExecutionId(site.tenantId, site.executionId);
      if (row !== undefined && isSettled(row)) return row;
      if (row !== undefined) await offers.look(row);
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
    if (await answersThread(graph, config, site.run.thread, resume, site.pauses)) {
      isRequeued = await savedChild(site, { ...site.run, resume });
      if (isRequeued) remoteChildSignals.queued();
    }
  }
}

/** The child's settled row; `undefined` when it was given up meanwhile (#1850): it failed for its parent, which undoes it. */
const seenRow = (
  ...[graph, config, site]: Parameters<typeof settledRow>
): Promise<SeenRow | undefined> =>
  settledRow(graph, config, site).catch((error: unknown) => {
    if (isGraphInterrupt(error) || !isGivenUp(site.signal)) throw error;
    return undefined;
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
  const seen = await seenRow(graph, config, site);
  const last = await lastStateOf(graph, config, site.run.thread);
  const inherited = site.run.initial.child.inheritedUsage;
  const state = last === undefined ? {} : { state: recordedElsewhere(last, inherited) };
  await budgets?.takeRecordedElsewhere(state.state?.usage ?? []);
  if (seen === undefined) {
    return {
      error: givenUpEnd(site.executionId),
      ...state,
      failed: true,
      announces: true,
    };
  }
  const { row, isSeen } = seen;
  // its finish is announced by the worker that completed its row, never here (#562)
  if (row.status === ExecutionRecordStatus.Answered)
    return { ...state, failed: false, announces: false };
  const error = remoteFailureOf(row.failure);
  return { error, ...state, failed: true, announces: isSeen };
}
