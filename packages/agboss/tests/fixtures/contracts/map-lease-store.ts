/**
 * A lease store as a store author outside the core writes one (#481): built only from the public
 * entries — the contract, its types, the framework's clock and the instance's context. Its rows
 * live in a `LeaseTable` both instances of a test share (its "backing store"). The broken stores
 * of the AC2 fixtures are subclasses of it.
 */
import {
  BeginUndoAnswer,
  ExecutionLeaseRepository,
  type ApplicationContext,
  type CancelRequestOptions,
  type Clock,
  type ExecutionIdentity,
  type ExecutionLease,
  type ExecutionTree,
  type FrameworkHold,
  type FrameworkHoldRequest,
  type HeldTreePage,
  type HeldTreeQuery,
  type NewStatusTransition,
  heldCursorOf,
  heldCursorParsed,
  InterruptMode,
  type PauseMarks,
  type StopMark,
  type TreeMarks,
  type UndoLease,
  type TreeUndoMark,
  type UndoRequest,
  ExecutionError,
  type PendingSteer,
  type SteerClaim,
  type SteerRecorded,
  type SteerRecording,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
  type ErasureScope,
  type ScopedTreePage,
  type TreeKeys,
  TreeGone,
} from "../../../src/index.js";
import { holdReasonOfWord } from "../../../src/stores/index.js";
import {
  cancelledErasure,
  ErasureRows,
  forksOfTree,
  keptKeys,
  linkedFork,
  markedErased,
  openedErasure,
  scopedTrees,
  steerErasureChecked,
} from "./map-lease-erasure.js";

import {
  assertTreeUndoByRoot,
  begunUndoOf,
  finishedUndoOf,
  pauseFencedOf,
  refusesStop,
  undoMarksOf,
  type UndoFence,
} from "../../../src/stores/index.js";
import type { Milliseconds } from "../../../src/units/index.js";

/** The backing store: the leases by tree. */
export class LeaseTable {
  readonly rows = new Map<string, ExecutionLease>();
  /** The trees whose last lease was released, not left to expire (#501: no previous holder). */
  readonly released = new Set<string>();
  /** The trees whose lease its holder yielded (#516): still its own. */
  readonly yielded = new Set<string>();
  /** The trees whose lease its holder finished (#520): never taken again. */
  readonly finished = new Set<string>();
  /** Every execution id handed out (#591), by the id alone. */
  readonly executionIds = new Set<string>();
  /** The root each execution id was claimed under (#1689). */
  readonly rootOf = new Map<string, string>();
  /** The trees whose cancel was requested (#909). */
  readonly cancelRequested = new Set<string>();
  /** The trees' stop marks (#1341b): the mode only escalates. */
  readonly stops = new Map<string, InterruptMode>();
  /** The trees' undos, and the trees stopped while they were held. */
  readonly undos = new Map<string, readonly TreeUndoMark[]>();
  readonly heldStops = new Set<string>();
  /** The root of every execution id: which tree a child's lease is of. */
  readonly roots = new Map<string, string>();
  /** The trees' external pauses (#1341c) and the fences that outlive them. */
  readonly pauses = new Map<string, { readonly reason?: string; readonly mode: InterruptMode }>();
  readonly fences = new Map<string, number>();
  /** The trees' framework holds (#1458). */
  readonly holds = new Map<string, FrameworkHold>();
  readonly epochs = new Map<string, number>();
  /** The trees' pending directives (#1529). */
  readonly steers = new Map<string, PendingSteer>();
  /** The erasure's jobs, the keys the trees' rows keep and the erased trees (#1471, #1597). */
  readonly erasure = new ErasureRows();
}

const keyOf = (tenantId: string, rootExecutionId: string): string =>
  JSON.stringify([tenantId, rootExecutionId]);

/** `ExecutionError.Erased` for `writer`'s write of an erased tree (#1604), else nothing. */
function erasedRefusal(
  table: LeaseTable,
  tree: ExecutionTree,
  writer: string,
): Promise<never> | undefined {
  const { tenantId, rootExecutionId } = tree;
  if (!table.erasure.erased.has(keyOf(tenantId, rootExecutionId))) return undefined;
  const facts = { scopeKey: "write", tenantId, leaseExecutionId: rootExecutionId, rootExecutionId };
  return Promise.reject(new ExecutionError.Erased({ ...facts, token: 0, effect: writer }));
}

/** Whether the hold is the one of `epoch`; any when none is named. */
const isEpochOf = (hold: FrameworkHold, epoch: number | undefined): boolean =>
  epoch === undefined || hold.holdEpoch === epoch;

const isSameLease = (stored: ExecutionLease | undefined, held: ExecutionLease): boolean =>
  stored?.token === held.token && stored.holderInstanceId === held.holderInstanceId;

export class MapExecutionLeaseRepository extends ExecutionLeaseRepository {
  constructor(
    private readonly table: LeaseTable,
    private readonly clock: Pick<Clock, "now">,
    private readonly application: ApplicationContext,
  ) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  /** The backing store's ids (#591): what a broken subclass reads and writes in steps. */
  protected get executionIds(): Set<string> {
    return this.table.executionIds;
  }

  async claimExecutionId(identity: ExecutionIdentity): Promise<boolean> {
    const { executionId, tenantId, forkedFrom } = identity;
    if (this.executionIds.has(executionId)) return false;
    if (forkedFrom !== undefined) {
      const { rootExecutionId } = forkedFrom;
      const key = keyOf(tenantId, rootExecutionId);
      linkedFork(
        this.table.erasure,
        { tenantId, rootExecutionId: executionId, key: keyOf(tenantId, executionId) },
        { ...forkedFrom, key, isKnownRoot: this.table.erasure.keys.has(key) },
      );
    }
    this.executionIds.add(executionId);
    this.table.rootOf.set(executionId, identity.rootExecutionId ?? executionId);
    // a root's row keeps the owner and thread it was started for: where an erasure finds it
    if ((identity.rootExecutionId ?? executionId) === executionId) {
      const tree = { tenantId, rootExecutionId: executionId };
      keptKeys(this.table.erasure, keyOf(tenantId, executionId), tree, identity);
    }
    return true;
  }

  requestCancel(
    tree: ExecutionTree,
    _transition?: NewStatusTransition,
    options?: CancelRequestOptions,
  ): Promise<boolean> {
    const refused = erasedRefusal(this.table, tree, "requestCancel");
    if (refused !== undefined) return refused;
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    const hold = this.table.holds.get(key);
    const expected = options?.expectedHoldEpoch;
    // #1552: bound to the hold at that epoch, no lift latched
    if (expected !== undefined && (hold?.liftAt !== null || hold.holdEpoch !== expected))
      return Promise.resolve(false);
    this.table.cancelRequested.add(key);
    return Promise.resolve(true);
  }

  requestStop(tree: ExecutionTree, mode: InterruptMode): Promise<boolean> {
    const refused = erasedRefusal(this.table, tree, "requestStop");
    if (refused !== undefined) return refused;
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    const fence = this.#undoFenceOf(key);
    if (refusesStop(fence)) return Promise.resolve(false);
    if (fence.isHeld) this.table.heldStops.add(key);
    if (this.table.stops.get(key) !== InterruptMode.Immediate) this.table.stops.set(key, mode);
    return Promise.resolve(true);
  }

  async beginUndo(
    tree: ExecutionTree,
    lease: UndoLease,
    undo: UndoRequest,
  ): Promise<BeginUndoAnswer> {
    assertTreeUndoByRoot(tree.rootExecutionId, lease, undo.scope);
    return this.#underLease(tree, lease, "beginUndo", BeginUndoAnswer.LeaseLost, (key) => {
      const { answer, undos } = begunUndoOf(this.#undoFenceOf(key), undo);
      if (undos !== undefined) this.table.undos.set(key, undos);
      return answer;
    });
  }

  finishUndo(tree: ExecutionTree, lease: UndoLease, undoId: string): Promise<boolean> {
    return this.#underLease(tree, lease, "finishUndo", false, (key) => {
      const undos = finishedUndoOf(this.#undoFenceOf(key), undoId);
      if (undos !== undefined) this.table.undos.set(key, undos);
      return true;
    });
  }

  async markedOf(tree: ExecutionTree): Promise<TreeMarks> {
    const stop = await this.stopOf(tree);
    return {
      isCancelRequested: await this.isCancelRequested(tree),
      ...(stop === undefined ? {} : { stop }),
      ...undoMarksOf(this.#undoFenceOf(keyOf(tree.tenantId, tree.rootExecutionId))),
      ...(await this.pauseOf(tree)),
    };
  }

  #undoFenceOf(key: string): UndoFence {
    return {
      undos: this.table.undos.get(key) ?? [],
      isHeldStop: this.table.heldStops.has(key),
      isStopped: this.table.stops.has(key),
      isCancelled: this.table.cancelRequested.has(key),
      isHeld: this.table.holds.get(key)?.liftAt === null,
    };
  }

  /** Whether the lease is the caller's, live, and one of the tree. */
  #isHeldBy({ tenantId, rootExecutionId }: ExecutionTree, lease: UndoLease): boolean {
    const { leaseExecutionId, token, holderInstanceId } = lease;
    const held = this.table.rows.get(keyOf(tenantId, leaseExecutionId));
    if (held?.token !== token || held.holderInstanceId !== holderInstanceId) return false;
    const isOfTree =
      leaseExecutionId === rootExecutionId ||
      this.table.rootOf.get(leaseExecutionId) === rootExecutionId;
    return isOfTree && this.#heldKeyOf(held) !== undefined;
  }

  /** `write` on the tree's row once the caller's lease is a live one of the tree and no pause fences it. */
  async #underLease<TAnswer>(
    tree: ExecutionTree,
    lease: UndoLease,
    writer: string,
    over: TAnswer,
    write: (key: string) => TAnswer,
  ): Promise<TAnswer> {
    await erasedRefusal(this.table, tree, writer);
    const { tenantId, rootExecutionId } = tree;
    const { leaseExecutionId } = lease;
    if (!this.#isHeldBy(tree, lease)) return over;
    const key = keyOf(tenantId, rootExecutionId);
    const token =
      leaseExecutionId === rootExecutionId ? lease.token : (this.table.rows.get(key)?.token ?? 0);
    const fenced = this.table.fences.get(key);
    if (fenced !== undefined && token <= fenced)
      throw pauseFencedOf({
        scopeKey: `${tenantId}:${leaseExecutionId}`,
        tenantId,
        leaseExecutionId,
        rootExecutionId,
        token: lease.token,
        name: "undo",
      });
    return write(key);
  }

  stopOf(tree: ExecutionTree): Promise<StopMark | undefined> {
    const mode = this.table.stops.get(keyOf(tree.tenantId, tree.rootExecutionId));
    return Promise.resolve(mode === undefined ? undefined : { mode });
  }

  requestPause(
    tree: ExecutionTree,
    request: { readonly mode: InterruptMode; readonly reason?: string | undefined },
  ): Promise<void> {
    const refused = erasedRefusal(this.table, tree, "requestPause");
    if (refused !== undefined) return refused;
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    const known = this.table.pauses.get(key)?.mode;
    this.table.pauses.set(key, {
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      mode: known === InterruptMode.Immediate ? InterruptMode.Immediate : request.mode,
    });
    if (request.mode === InterruptMode.Immediate) {
      const token = this.table.rows.get(key)?.token ?? 0;
      this.table.fences.set(key, Math.max(this.table.fences.get(key) ?? 0, token));
    }
    return Promise.resolve();
  }

  unpause(tree: ExecutionTree): Promise<void> {
    const refused = erasedRefusal(this.table, tree, "unpause");
    if (refused !== undefined) return refused;
    this.table.pauses.delete(keyOf(tree.tenantId, tree.rootExecutionId));
    return Promise.resolve();
  }

  raiseFrameworkHold(tree: ExecutionTree, request: FrameworkHoldRequest): Promise<FrameworkHold> {
    const refused = erasedRefusal(this.table, tree, "raiseFrameworkHold");
    if (refused !== undefined) return refused;
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    const token = this.table.rows.get(key)?.token ?? 0;
    this.table.fences.set(key, Math.max(this.table.fences.get(key) ?? 0, token));
    const known = this.table.holds.get(key);
    if (known !== undefined) return Promise.resolve(known);
    const hold: FrameworkHold = {
      // #1851: a word this build does not know is a hold all the same
      ...holdReasonOfWord(request.reason),
      ...(request.heldByBuildId === undefined ? {} : { heldByBuildId: request.heldByBuildId }),
      heldAt: this.clock.now().getTime(),
      liftAt: null,
      holdEpoch: (this.table.epochs.get(key) ?? 0) + 1,
    };
    this.table.epochs.set(key, hold.holdEpoch);
    this.table.holds.set(key, hold);
    return Promise.resolve(hold);
  }

  latchHoldLift(tree: ExecutionTree, holdEpoch?: number): Promise<FrameworkHold | undefined> {
    const refused = erasedRefusal(this.table, tree, "latchHoldLift");
    if (refused !== undefined) return refused;
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    const known = this.table.holds.get(key);
    if (known === undefined || !isEpochOf(known, holdEpoch)) return Promise.resolve(undefined);
    const latched = { ...known, liftAt: known.liftAt ?? this.clock.now().getTime() };
    this.table.holds.set(key, latched);
    return Promise.resolve(latched);
  }

  clearFrameworkHold(
    tree: ExecutionTree,
    _transition?: NewStatusTransition,
    holdEpoch?: number,
  ): Promise<void> {
    const refused = erasedRefusal(this.table, tree, "clearFrameworkHold");
    if (refused !== undefined) return refused;
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    const epoch = this.table.holds.get(key)?.holdEpoch;
    if (holdEpoch === undefined || holdEpoch === epoch) this.table.holds.delete(key);
    return Promise.resolve();
  }

  recordSteer(tree: ExecutionTree, recording: SteerRecording): Promise<SteerRecorded> {
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    if (this.table.cancelRequested.has(key) || this.table.stops.has(key))
      return Promise.reject(new ExecutionError.AlreadyTerminal({ message: "ending" }));
    if (this.table.holds.has(key))
      return Promise.reject(new ExecutionError.Held({ message: "held" }));
    try {
      steerErasureChecked(this.table.erasure, key, tree, recording);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    keptKeys(this.table.erasure, key, tree, {
      ownerId: recording.ownerId,
      threadId: recording.transition.threadId,
    });
    const stored = this.table.steers.get(key);
    this.table.steers.set(key, { ...recording.steer });
    return Promise.resolve({
      superseded: stored === undefined || stored.claimKey !== undefined ? undefined : stored,
    });
  }

  pendingSteerOf(tree: ExecutionTree): Promise<PendingSteer | undefined> {
    return Promise.resolve(this.table.steers.get(keyOf(tree.tenantId, tree.rootExecutionId)));
  }

  claimSteer(
    tree: ExecutionTree,
    steerId: string,
    claimKey: string,
  ): Promise<SteerClaim | undefined> {
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    const stored = this.table.steers.get(key);
    if (stored?.steerId !== steerId) return Promise.resolve(undefined);
    if (stored.claimKey === undefined) {
      const steer = { ...stored, claimKey };
      this.table.steers.set(key, steer);
      return Promise.resolve({ steer, isFirst: true });
    }
    return Promise.resolve(
      stored.claimKey === claimKey ? { steer: stored, isFirst: false } : undefined,
    );
  }

  clearSteer(tree: ExecutionTree, steerId: string): Promise<PendingSteer | undefined> {
    const refused = erasedRefusal(this.table, tree, "clearSteer");
    if (refused !== undefined) return refused;
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    const stored = this.table.steers.get(key);
    if (stored?.steerId !== steerId) return Promise.resolve(undefined);
    this.table.steers.delete(key);
    return Promise.resolve(stored);
  }

  openErasure(request: ErasureOpen): Promise<ErasureJob> {
    return Promise.resolve(openedErasure(this.table.erasure, request, this.now()));
  }
  actorRewriteOf(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  erasureJobOf(jobId: string): Promise<ErasureJob | undefined> {
    return Promise.resolve(this.table.erasure.jobs.get(jobId));
  }
  unfinishedErasures(): Promise<readonly []> {
    return Promise.resolve([]);
  }
  claimErasure(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  saveErasureState(): Promise<boolean> {
    return Promise.resolve(false);
  }
  finishErasure(): Promise<boolean> {
    return Promise.resolve(false);
  }
  cancelErasure(jobId: string): Promise<ErasureCancelOutcome> {
    return Promise.resolve(cancelledErasure(this.table.erasure, jobId));
  }
  forksOf(
    source: ExecutionTree,
    query: { readonly limit: number; readonly after?: string | undefined },
  ): Promise<ScopedTreePage> {
    const isCancelRequested = (key: string): boolean => this.table.cancelRequested.has(key);
    return Promise.resolve(forksOfTree(this.table.erasure, source, isCancelRequested, query));
  }

  treesOfScope(
    scope: ErasureScope,
    query: { readonly limit: number; readonly after?: string | undefined },
  ): Promise<ScopedTreePage> {
    const isCancelRequested = (key: string): boolean => this.table.cancelRequested.has(key);
    return Promise.resolve(scopedTrees(this.table.erasure, scope, isCancelRequested, query));
  }
  treeGoneOf({
    tenantId,
    executionId,
  }: {
    readonly tenantId: string;
    readonly executionId: string;
  }): Promise<TreeGone | undefined> {
    const root = this.table.rootOf.get(executionId) ?? executionId;
    const isErased = this.table.erasure.erased.has(keyOf(tenantId, root));
    return Promise.resolve(isErased ? TreeGone.Erased : undefined);
  }
  markErased(tree: ExecutionTree & Pick<TreeKeys, "ownerId" | "threadId">): Promise<boolean> {
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    // the free text of the row goes: the pause's reason and the hold (#1604), the pending directive (#1529)
    const pause = this.table.pauses.get(key);
    if (pause !== undefined) this.table.pauses.set(key, { mode: pause.mode });
    this.table.holds.delete(key);
    return Promise.resolve(markedErased(this.table.erasure, this.table.steers, key, tree));
  }

  listFrameworkHolds(query: HeldTreeQuery): Promise<HeldTreePage> {
    const after = heldCursorParsed(query.after);
    const all = [...this.table.holds]
      .map(([key, hold]) => {
        const [tenantId = "", rootExecutionId = ""] = JSON.parse(key) as string[];
        return { tenantId, rootExecutionId, hold };
      })
      .filter((one) => query.tenantId === undefined || one.tenantId === query.tenantId)
      .filter((one) => query.reason === undefined || one.hold.reason === query.reason)
      .filter(
        (one) =>
          query.heldByBuildId === undefined || one.hold.heldByBuildId === query.heldByBuildId,
      )
      .sort((a, b) =>
        a.tenantId === b.tenantId
          ? a.rootExecutionId < b.rootExecutionId
            ? -1
            : 1
          : a.tenantId < b.tenantId
            ? -1
            : 1,
      )
      .filter(
        (one) =>
          after === undefined ||
          one.tenantId > after.tenantId ||
          (one.tenantId === after.tenantId && one.rootExecutionId > after.rootExecutionId),
      );
    const items = all.slice(0, query.limit);
    const last = items.at(-1);
    return Promise.resolve({
      items,
      ...(all.length > query.limit && last !== undefined ? { next: heldCursorOf(last) } : {}),
    });
  }

  pauseOf(tree: ExecutionTree): Promise<PauseMarks> {
    const key = keyOf(tree.tenantId, tree.rootExecutionId);
    const pause = this.table.pauses.get(key);
    const fence = this.table.fences.get(key);
    const hold = this.table.holds.get(key);
    return Promise.resolve({
      ...(hold === undefined ? {} : { hold }),
      ...(pause === undefined ? {} : { pause }),
      ...(fence === undefined ? {} : { fencedThroughToken: fence }),
    });
  }

  isCancelRequested(tree: ExecutionTree): Promise<boolean> {
    return Promise.resolve(
      this.table.cancelRequested.has(keyOf(tree.tenantId, tree.rootExecutionId)),
    );
  }

  /** The time the lease of `key` has left (G7: a yield's answer), never below 0. */
  #remainingOf(key: string): Milliseconds {
    const expiresAt = this.table.rows.get(key)?.expiresAt.getTime() ?? 0;
    return Math.max(0, expiresAt - this.now()) as Milliseconds;
  }

  /** The time, in milliseconds: the store's clock (#533: `seam.storeClock`). */
  protected now(): number {
    return this.clock.now().getTime();
  }

  /** Whether `stored` still holds its tree now. */
  protected isValid(stored: ExecutionLease | undefined): boolean {
    return stored !== undefined && stored.expiresAt.getTime() > this.now();
  }

  /** Whether a take of the tree would find its lease free now (#695: what a broken take checks). */
  protected isFreeNow(tenantId: string, rootExecutionId: string): boolean {
    const key = keyOf(tenantId, rootExecutionId);
    return !this.isValid(this.table.rows.get(key)) && !this.table.finished.has(key);
  }

  acquire(
    tenantId: string,
    rootExecutionId: string,
    lease: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    const key = keyOf(tenantId, rootExecutionId);
    const stored = this.table.rows.get(key);
    if (this.isValid(stored) || this.table.finished.has(key)) return Promise.resolve(undefined);
    const taken: ExecutionLease = {
      tenantId,
      rootExecutionId,
      holderInstanceId: this.application.instanceId,
      token: (stored?.token ?? 0) + 1,
      expiresAt: new Date(this.now() + lease),
      remaining: lease,
      ...(stored === undefined || this.table.released.has(key)
        ? {}
        : {
            takenOverFrom: {
              holderInstanceId: stored.holderInstanceId,
              token: stored.token,
            },
          }),
    };
    this.table.rows.set(key, taken);
    this.table.released.delete(key);
    return Promise.resolve(taken);
  }

  renew(executionLease: ExecutionLease, lease: Milliseconds): Promise<Milliseconds | undefined> {
    const key = this.#heldKeyOf(executionLease);
    if (key === undefined) return Promise.resolve(undefined);
    this.table.rows.set(key, { ...executionLease, expiresAt: new Date(this.now() + lease) });
    return Promise.resolve(lease);
  }

  release(executionLease: ExecutionLease): Promise<void> {
    const key = keyOf(executionLease.tenantId, executionLease.rootExecutionId);
    if (isSameLease(this.table.rows.get(key), executionLease)) {
      // kept, expired now: the next holder's epoch counts on from it
      this.table.rows.set(key, { ...executionLease, expiresAt: new Date(this.now()) });
      this.table.released.add(key);
    }
    return Promise.resolve();
  }

  retire(executionLease: ExecutionLease): Promise<void> {
    const key = keyOf(executionLease.tenantId, executionLease.rootExecutionId);
    // in one step with the release: an acquire in between would take the finished key
    if (isSameLease(this.table.rows.get(key), executionLease)) this.table.finished.add(key);
    return this.release(executionLease);
  }

  yield(executionLease: ExecutionLease): Promise<Milliseconds | undefined> {
    const key = this.#heldKeyOf(executionLease);
    if (key === undefined) return Promise.resolve(undefined);
    this.table.yielded.add(key);
    return Promise.resolve(this.#remainingOf(key));
  }

  reclaim(
    executionLease: ExecutionLease,
    lease: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    const key = this.#heldKeyOf(executionLease);
    if (key === undefined) return Promise.resolve(undefined);
    const { tenantId, rootExecutionId, holderInstanceId } = executionLease;
    const token = executionLease.token + 1;
    const expiresAt = new Date(this.now() + lease);
    const reclaimed = {
      ...{ tenantId, rootExecutionId, holderInstanceId, token, expiresAt },
      remaining: lease,
    };
    this.table.rows.set(key, reclaimed);
    this.table.yielded.delete(key);
    // under an `Immediate` pause the reclaimed token inherits the fence, in this same step (#1341c)
    // the framework's hold (#1458) fences the same way
    if (this.table.pauses.get(key)?.mode === InterruptMode.Immediate || this.table.holds.has(key))
      this.table.fences.set(key, Math.max(this.table.fences.get(key) ?? 0, token));
    return Promise.resolve(reclaimed);
  }

  /**
   * The key of `executionLease` while it is still its holder's: not taken, not released, not
   * expired (#534: at `expiresAt` it is over for its holder too).
   */
  #heldKeyOf(executionLease: ExecutionLease): string | undefined {
    const key = keyOf(executionLease.tenantId, executionLease.rootExecutionId);
    const stored = this.table.rows.get(key);
    const isHeld =
      isSameLease(stored, executionLease) && !this.table.released.has(key) && this.isValid(stored);
    return isHeld ? key : undefined;
  }
}
