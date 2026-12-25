import type {
  ErasureCancelOutcome,
  ErasureJob,
  ErasureOpen,
  ActorRewriteRecord,
  ErasureStatus,
  TreeKeys,
} from "../infrastructure/execution-erasure.js";
import type { DataMap } from "../infrastructure/data-map.js";
import { EXECUTION_LEASE_DATA_MAP } from "../infrastructure/store-data-maps.js";
import type { InterruptMode } from "../app/interrupt-types.js";
import type { NewStatusTransition } from "../turns/index.js";
import {
  ExecutionLeaseRepository,
  type ExecutionIdentity,
  type ExecutionLease,
  type PauseMarks,
  type FrameworkHold,
  type FrameworkHoldRequest,
  type HeldTreePage,
  type HeldTreeQuery,
  type CancelRequestArgs,
  type PauseRequest,
  type StopMark,
  type TreeMarks,
} from "../infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { Milliseconds } from "../units/index.js";
import type { ClaimedExecution } from "../infrastructure/tree-gone.js";
import type { LeaseGate } from "./leases.js";
import { demandReadsOf } from "../infrastructure/lease-demand-delegates.js";

/** The instance's lease store behind its gate: every call waits while the instance is frozen. */
export class GatedExecutionLeaseRepository extends ExecutionLeaseRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_LEASE_DATA_MAP;

  constructor(
    private readonly repository: ExecutionLeaseRepository,
    private readonly gate: LeaseGate,
  ) {
    super();
    Object.assign(this, demandReadsOf(repository));
  }

  ping = (): Promise<void> => this.#passed(() => this.repository.ping());

  claimExecutionId = (identity: ExecutionIdentity): Promise<boolean> =>
    this.#passed(() => this.repository.claimExecutionId(identity));

  acquire = (
    tenantId: string,
    rootExecutionId: string,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined> =>
    this.#passed(() => this.repository.acquire(tenantId, rootExecutionId, duration));

  renew = (
    executionLease: ExecutionLease,
    duration: Milliseconds,
  ): Promise<Milliseconds | undefined> =>
    this.#passed(() => this.repository.renew(executionLease, duration));

  release = (executionLease: ExecutionLease): Promise<void> =>
    this.#passed(() => this.repository.release(executionLease));

  retire = (executionLease: ExecutionLease): Promise<void> =>
    this.#passed(() => this.repository.retire(executionLease));

  yield = (executionLease: ExecutionLease): Promise<Milliseconds | undefined> =>
    this.#passed(() => this.repository.yield(executionLease));

  reclaim = (
    executionLease: ExecutionLease,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined> =>
    this.#passed(() => this.repository.reclaim(executionLease, duration));

  requestCancel = (...args: CancelRequestArgs): Promise<boolean> =>
    this.#passed(() => this.repository.requestCancel(...args));

  requestStop = (
    tree: ExecutionTree,
    mode: InterruptMode,
    transition?: NewStatusTransition,
  ): Promise<boolean> => this.#passed(() => this.repository.requestStop(tree, mode, transition));

  readonly beginUndo: ExecutionLeaseRepository["beginUndo"] = (t, l, u) =>
    this.#passed(() => this.repository.beginUndo(t, l, u));

  readonly finishUndo: ExecutionLeaseRepository["finishUndo"] = (t, l, u) =>
    this.#passed(() => this.repository.finishUndo(t, l, u));

  stopOf(tree: ExecutionTree): Promise<StopMark | undefined> {
    return this.repository.stopOf(tree);
  }

  async requestPause(
    tree: ExecutionTree,
    request: PauseRequest,
    transition?: NewStatusTransition,
  ): Promise<void> {
    await this.gate.passed();
    return this.repository.requestPause(tree, request, transition);
  }

  async unpause(tree: ExecutionTree, transition?: NewStatusTransition): Promise<void> {
    await this.gate.passed();
    return this.repository.unpause(tree, transition);
  }

  pauseOf(tree: ExecutionTree): Promise<PauseMarks> {
    return this.repository.pauseOf(tree);
  }

  async raiseFrameworkHold(
    tree: ExecutionTree,
    request: FrameworkHoldRequest,
    transition?: NewStatusTransition,
  ): Promise<FrameworkHold> {
    await this.gate.passed();
    return this.repository.raiseFrameworkHold(tree, request, transition);
  }

  async latchHoldLift(tree: ExecutionTree, holdEpoch?: number): Promise<FrameworkHold | undefined> {
    await this.gate.passed();
    return this.repository.latchHoldLift(tree, holdEpoch);
  }

  async clearFrameworkHold(
    ...given: Parameters<ExecutionLeaseRepository["clearFrameworkHold"]>
  ): Promise<void> {
    await this.gate.passed();
    return this.repository.clearFrameworkHold(...given);
  }

  listFrameworkHolds(query: HeldTreeQuery): Promise<HeldTreePage> {
    return this.repository.listFrameworkHolds(query);
  }

  readonly recordSteer: ExecutionLeaseRepository["recordSteer"] = (t, r) =>
    this.#passed(() => this.repository.recordSteer(t, r));

  readonly pendingSteerOf: ExecutionLeaseRepository["pendingSteerOf"] = (t) =>
    this.repository.pendingSteerOf(t);

  readonly claimSteer: ExecutionLeaseRepository["claimSteer"] = (t, s, k) =>
    this.#passed(() => this.repository.claimSteer(t, s, k));

  readonly clearSteer: ExecutionLeaseRepository["clearSteer"] = (t, s) =>
    this.#passed(() => this.repository.clearSteer(t, s));

  /** `call` once the gate lets calls through. */
  async #passed<TValue>(call: () => Promise<TValue>): Promise<TValue> {
    await this.gate.passed();
    return call();
  }

  async openErasure(request: ErasureOpen): Promise<ErasureJob> {
    await this.gate.passed();
    return this.repository.openErasure(request);
  }

  actorRewriteOf(
    tenantId: string,
    lookupHashes: readonly string[],
  ): Promise<ActorRewriteRecord | undefined> {
    return this.repository.actorRewriteOf(tenantId, lookupHashes);
  }

  erasureJobOf(jobId: string): Promise<ErasureJob | undefined> {
    return this.repository.erasureJobOf(jobId);
  }

  unfinishedErasures(limit: number): Promise<readonly ErasureJob[]> {
    return this.repository.unfinishedErasures(limit);
  }

  async claimErasure(jobId: string, duration: Milliseconds): Promise<ErasureJob | undefined> {
    await this.gate.passed();
    return this.repository.claimErasure(jobId, duration);
  }

  async saveErasureState(
    job: ErasureJob,
    next: { readonly status: ErasureStatus; readonly state: string },
    duration: Milliseconds,
  ): Promise<boolean> {
    await this.gate.passed();
    return this.repository.saveErasureState(job, next, duration);
  }

  async finishErasure(job: ErasureJob, report: string): Promise<boolean> {
    await this.gate.passed();
    return this.repository.finishErasure(job, report);
  }

  async cancelErasure(jobId: string): Promise<ErasureCancelOutcome> {
    await this.gate.passed();
    return this.repository.cancelErasure(jobId);
  }

  readonly treesOfScope: ExecutionLeaseRepository["treesOfScope"] = (scope, page) =>
    this.repository.treesOfScope(scope, page);

  readonly forksOf: ExecutionLeaseRepository["forksOf"] = (...asked) =>
    this.repository.forksOf(...asked);

  async markErased(tree: ExecutionTree & Pick<TreeKeys, "ownerId" | "threadId">): Promise<boolean> {
    await this.gate.passed();
    return this.repository.markErased(tree);
  }

  override readonly closeUnusedExecutionId = async (execution: ClaimedExecution): Promise<void> =>
    this.repository.closeUnusedExecutionId?.(execution);

  override readonly isLeaseRemoved = async (tree: ExecutionTree): Promise<boolean> =>
    (await this.repository.isLeaseRemoved?.(tree)) === true;

  readonly treeGoneOf: ExecutionLeaseRepository["treeGoneOf"] = (execution) =>
    this.repository.treeGoneOf(execution);

  markedOf(tree: ExecutionTree): Promise<TreeMarks> {
    return this.repository.markedOf(tree);
  }

  isCancelRequested(tree: ExecutionTree): Promise<boolean> {
    // a read, not an ask for a lease: a frozen instance's frozen ask is the take's (#520), not this
    return this.repository.isCancelRequested(tree);
  }
}
