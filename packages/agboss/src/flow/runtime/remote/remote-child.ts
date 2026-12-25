import { joinedSpend } from "../../../finops/pass-spend.js";
import { executionScopeOf } from "../carried-scope.js";
import { carrySpend } from "../carried-spend.js";
import { readLostSpend, type LostSpendReader } from "../lost-spend-store.js";
import type { BaseCheckpointSaver } from "../../../langchain-adapter/checkpoints.js";
import { isGraphInterrupt } from "../../../langchain-adapter/graph.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import { ExecutionRecordStatus } from "../../../infrastructure/execution-record.repository.js";
import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
  WithdrawalLease,
} from "../../../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../../../infrastructure/clock.js";
import type { BuildRef } from "../../../turns/index.js";
import type { ExecutionTreeRepository } from "../../../infrastructure/execution-tree.repository.js";
import type { RateLimitRepository } from "../../../infrastructure/rate-limit.repository.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { PausedExecutionRepository } from "../../../infrastructure/paused-execution.repository.js";
import type { Milliseconds } from "../../../units/index.js";
import { ChildPlacement } from "../../child-placement.js";
import type { ExecutionGraph } from "../build.js";
import type { ExecutionStateType } from "../state.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { ExecutionDeadline } from "../../../budgets/execution-deadline.js";
import type { BudgetMeter } from "../../../budgets/execution-budgets.js";
import type { RemoteChildRun } from "./remote-child-run.js";
import { BegunChildLeft } from "./remote-claim.js";
import { settledRow, type SeenRow } from "./remote-wait.js";
import { remoteFailureOf } from "./remote-failure.js";
import type { ChildTree } from "./child-tree.js";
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
  readonly trees?: Pick<ExecutionTreeRepository, "findByIdInTree"> | undefined;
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
  /** The pauses of the tree (#1614): whether an answer handed down to a child was taken. Absent: every one was. */
  readonly pauses?:
    Pick<PausedExecutionRepository, "findAllByTenantIdAndRootExecutionId"> | undefined;
  /** Waits for the children that may still complete an effect (#1850); absent outside an application's instance. */
  readonly settled?: SettleChildren | undefined;
  /** Called once a row is queued: the snapshot of that build is stored, or saved again (#1614). It never rejects: a failure is logged. */
  readonly keepSnapshot?: ((child: QueuedChildExecution) => Promise<void>) | undefined;
  /** Yields the holder's lease in `ExecutionLeaseRepository` while waiting for remote children (#333 PR 4). */
  readonly yieldWhile?: (<T>(wait: () => Promise<T>) => Promise<T>) | undefined;
  /** Rejects when the holder lost its lease: its child is then the next holder's to wait for or to give up (#1897). */
  readonly confirmHeld?: (() => Promise<WithdrawalLease>) | undefined;
  /** Whether the queue's store sees the leases' rows (#1897): it then checks the parent's in the withdrawal's own transaction. */
  readonly areLeasesBesideQueue?: boolean | undefined;
  /** What lets no step of the waiting pass start any more: its tree's `AfterStep` pause or stop (#1882). */
  readonly stoppedAfterStep?: (() => Error | undefined) | undefined;
  /** Whether no worker runs the claimed child (#1882); a worker that was lost is told of by it. */
  readonly isIdle: (row: QueuedChildExecution) => Promise<boolean>;
}

/** What ends the wait for a claim beside its timeout: the execution's deadline. */
export interface WaitBound {
  readonly deadline: ExecutionDeadline;
  /** The launching step's path, and what the execution spent before it. */
  readonly path: readonly string[];
  readonly usage: readonly UsageRecord[];
}

/** One child the parent's node launches on any instance. */
export interface RemoteChildSite {
  readonly children: RemoteChildren;
  readonly checkpointer: BaseCheckpointSaver;
  /** The tree's pauses: an answer may name a reassigned one by another id of its chain (#946). */
  readonly pauses?: PausedExecutionRepository | undefined;
  /** The tree's keys: its worker keeps there what its stopped or failed step spent (#1872). */
  readonly lostSpend: LostSpendReader;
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
  /** Whether its undo closes it when it is given up after it had begun (#1897): it can hold an entry, on an instance that waits for children. */
  readonly isUndoable: boolean;
  /** The execution's deadline, and what its error says of the parent's step (#1897); none without one. */
  readonly bound?: WaitBound | undefined;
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

/**
 * The child's settled row, or why it was given up: meanwhile, by a launch that goes on without it (#1850), or after it had begun and lost
 * its worker, when nobody claimed it any more (#1897). Either way it failed for its parent, which undoes it.
 */
const seenRow = (
  ...[graph, config, site]: Parameters<typeof settledRow>
): Promise<SeenRow | { readonly givenUp: Error }> =>
  settledRow(graph, config, site).catch((error: unknown) => {
    if (error instanceof BegunChildLeft) return { givenUp: error.failure };
    if (isGraphInterrupt(error) || !isGivenUp(site.signal)) throw error;
    return { givenUp: givenUpEnd(site.executionId) };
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
  // what its worker's stopped or failed step spent is in no state of it (#1872)
  const tree = { tenantId: site.tenantId, rootExecutionId: site.rootExecutionId };
  const lost = await readLostSpend(site.lostSpend, tree, site.executionId);
  await budgets?.takeRecordedElsewhere(joinedSpend(state.state?.usage ?? [], lost));
  if ("givenUp" in seen) {
    carrySpend(seen.givenUp, lost, executionScopeOf(site.executionId));
    return { error: seen.givenUp, ...state, failed: true, announces: true };
  }
  const { row, isSeen } = seen;
  // its finish is announced by the worker that completed its row, never here (#562)
  if (row.status === ExecutionRecordStatus.Answered)
    return { ...state, failed: false, announces: false };
  const error = remoteFailureOf(row.failure);
  carrySpend(error, lost, executionScopeOf(site.executionId));
  return { error, ...state, failed: true, announces: isSeen };
}
