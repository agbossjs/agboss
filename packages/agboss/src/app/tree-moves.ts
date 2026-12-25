import type { PausePoint } from "./resting-point.js";
import { ResumeReason } from "../core/observability.js";
import { takeAndMoveResume } from "./tree-resume-take.js";
import { recoveryPassOf, RootCalls } from "./recovery-pass.js";
import { admittedUnder, heldRoot, recoveryTakeOf, warnedOfRecovery } from "./recovery-take.js";
import type * as Tmt from "./tree-move-types.js";
import type { InterruptedRun } from "../run/continue-agent.js";
import type { TreeResume } from "../run/resume-map.js";
import { endedAtTakeOf } from "./take-end.js";
import { leasedDeps, markedIfWithoutRecovery, treeOf } from "./tree-ends.js";
import type { RecordedAnswer } from "./resume.js";
import { announceResume, announceUnpause } from "./tree-resume.js";
import { expiredMove } from "./tree-expiry.js";
import { executionEventAt } from "./run-events.js";
import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { startedOrSaid } from "./unstarted-run.js";
import { withKnownContexts, withTreeOrigin } from "./tree-origin.js";
import type { ExecutionOutput } from "./types.js";
import type { AgentExecutionDeps } from "../run/types.js";
import { isUnwinding } from "../flow/runtime/compensation/unwinding-marks.js";
import { unpausedMove } from "./unpause-move.js";
import { orReleased } from "./lease-guard.js";
import { drainTree } from "./tree-drain.js";
import { isAdmitted } from "./answer-admission.js";
import { inPassOf } from "../flow/runtime/outside-step.js";
import { plannedOrHeld } from "./planned-or-held.js";
import { heldAtTakeoverLimit, heldUnread } from "./takeover-hold.js";
import { owedDeathSettled } from "./takeover-owed.js";
import { leftOutputOf } from "./left-tree.js";
import { keepRunningHeader } from "./execution-history.js";
import { bookDepsTreePrices } from "./settle-price-booking.js";

/** Cancel requests (#360), loaded with the first pass. */
const cancelRequests = () => lazyLoad(import("./cancel-requests.js"));

/** Finishing an undo under way at a lease take (#340 PR 4), loaded only when one is found. */
const takeover = () => lazyLoad(import("./unwinding-takeover.js"));

/**
 * Moving an execution tree under its lease (#265, Q58; the concurrent resumes of #267): one pass
 * at a time per tree on any instance; before the holder lets the tree rest paused it takes the
 * decisions resolved meanwhile (the drain), so no recorded decision waits for another call. A
 * resume whose decision a holder took returns the tree's current output. Tree keys are removed
 * when the tree finishes or fails; a lost lease or an interruption leaves everything to the next
 * holder — recovery (#265 S30), which continues a `running` tree from its last checkpoint.
 */

export type * from "./tree-move-types.js";

class TreeMover implements Tmt.TreeMoves {
  /** The roots a resume of this instance is moving or about to move: its own sweep leaves them. */
  readonly #resuming = new RootCalls();

  constructor(private readonly parts: Tmt.TreeMoveParts) {}

  async first(
    state: Tmt.TreeState,
    call: Tmt.TreeCall,
    pass: Tmt.TreePass,
    held?: HeldExecutionLease,
    parkFirst?: (deps: AgentExecutionDeps<string>) => Promise<void>,
  ): Promise<ExecutionOutput> {
    // #860: a run no recovery continues says so before its first pass, in its tree's keys
    await markedIfWithoutRecovery(call, this.parts.trees, treeOf(state));
    const lease = held ?? (await heldRoot(this.parts, state));
    await this.parts.pins?.begun(treeOf(state));
    // #1030: the history's header row, before the first step — feedback finds the execution from now on
    await keepRunningHeader(this.parts.deps, state);
    const firstPass: Tmt.PlannedPass =
      parkFirst === undefined
        ? { pass, isFirst: true }
        : { pass, isFirst: true, parkFirst: (at) => parkFirst(leasedDeps(this.parts.deps, at)) };
    return startedOrSaid(lease, this.drained(state, call, lease, firstPass));
  }

  async resumed(answer: RecordedAnswer, given: Tmt.TreeCall): Promise<ExecutionOutput> {
    const { deps } = this.parts;
    const { pause, run } = answer;
    // before anything is read: the sweep leaves the tree alone from here on (#633)
    const leaving = this.#resuming.enter(pause.rootExecutionId);
    try {
      const state = await withTreeOrigin(deps, {
        ...{ runId: pause.rootExecutionId, threadId: pause.threadId, tenantId: pause.tenantId },
        startedVersion: run?.startedVersion ?? deps.config.version,
      });
      // the answer is recorded: a tree pinned elsewhere (#1665) is moved by an instance of its own, whose sweep finds it
      if (!(await this.#movesHere(state))) return await leftOutputOf(this.parts, state);
      const { admissionOf } = this.parts;
      const hooks = {
        isAdmitted: (s: Tmt.TreeState, l: HeldExecutionLease, ps?: readonly PausePoint[]) =>
          admissionOf === undefined
            ? Promise.resolve(true)
            : isAdmitted({ deps, admissionOf }, s, l, ps),
        announce: (r: ResumeReason, res: TreeResume | undefined, s: Tmt.TreeState) =>
          this.announce(r, res, s),
        moveOn: (s: Tmt.TreeState, c: Tmt.TreeCall, l: HeldExecutionLease, f: Tmt.PlannedPass) =>
          this.#movedOn(s, c, l, f),
      };
      return await takeAndMoveResume(this.parts, hooks, state, given, run, pause.pauseId);
    } finally {
      leaving();
    }
  }

  async recovered(
    interrupted: InterruptedRun,
    call: Tmt.TreeCall,
    admit?: Tmt.AdmitRecovery,
    held?: HeldExecutionLease,
  ): Promise<ExecutionOutput | undefined> {
    if (this.#isBusy(interrupted)) return await held?.release().then(() => undefined);
    const { runId, threadId, tenantId, startedVersion } = interrupted;
    const found = { runId, threadId, tenantId, startedVersion };
    const take = recoveryTakeOf(this.parts, interrupted, found);
    const lease = held ?? (await this.parts.leases.tryHold(treeOf(found), take));
    if (lease === undefined) return undefined;
    if ((await endedAtTakeOf(this.parts, found, lease)) !== undefined) return undefined;
    const unread = await heldUnread(this.parts, found, lease);
    if (unread !== undefined) return unread;
    await bookDepsTreePrices(this.parts.deps, treeOf(found));
    const own = await admittedUnder(this.parts, lease, { interrupted, call, state: found }, admit);
    const { state } = own;
    const stuck = await heldAtTakeoverLimit(this.parts, state, lease);
    if (stuck !== undefined) return stuck;
    const facts = { reason: LeaseTakeoverReason.Recovered, ...lease.taken };
    const plan = () => recoveryPassOf(this.parts, own.interrupted, own.call, facts);
    const stopped = await plannedOrHeld(this.parts, state, lease, plan);
    if (stopped.held !== undefined) return stopped.held;
    const recovery = stopped.planned;
    if (recovery === undefined) {
      await lease.release();
      return undefined;
    }
    warnedOfRecovery(this.parts.deps, state, recovery, lease.taken);
    await orReleased(lease, () => this.announce(ResumeReason.Recovered, recovery.resume, state));
    return this.drained(state, own.call, lease, recovery);
  }

  async unpaused(
    found: Tmt.TreeState,
    call: Tmt.TreeCall,
    command: { readonly ownerId?: string | undefined; readonly reason?: string | undefined },
  ): Promise<ExecutionOutput> {
    // before anything is read: the sweep leaves the tree alone from here on (#633)
    const leaving = this.#resuming.enter(found.runId);
    try {
      const state = await withKnownContexts(this.parts.deps, found);
      const hooks: Parameters<typeof unpausedMove>[1] = {
        movesHere: () => this.#movesHere(state),
        endedAtTake: (at, lease) => endedAtTakeOf(this.parts, at, lease, true),
        announce: (reason, resume, at, unpauseReason) =>
          reason === ResumeReason.Unpaused
            ? announceUnpause(this.parts.deps, at, unpauseReason)
            : this.announce(reason, resume, at),
        drained: (at, held, planned) => this.#movedOn(at, call, held, planned),
      };
      return await unpausedMove(this.parts, hooks, state, call, command);
    } finally {
      leaving();
    }
  }

  /** Whether this instance may move the tree: any tree nothing pins elsewhere (#1665). */
  async #movesHere(state: Tmt.TreeState): Promise<boolean> {
    return (await this.parts.pins?.movesHere(treeOf(state))) ?? true;
  }

  async endIfEnding(interrupted: InterruptedRun): Promise<boolean> {
    if (this.#isBusy(interrupted)) return false;
    if (await (await cancelRequests()).endIfCancelled(this.parts, interrupted)) return true;
    return (
      (await isUnwinding(this.parts.trees, treeOf(interrupted))) &&
      (await takeover()).endUnwindingIfFree(this.parts, interrupted)
    );
  }

  async expired(
    interrupted: InterruptedRun,
    call: Tmt.TreeCall,
    taking?: Tmt.ExpiryTaking,
  ): Promise<void> {
    if (this.#isBusy(interrupted)) return;
    const hooks = {
      // the look waits for this end before its next tree (#1850)
      endedAtTake: (state: Tmt.TreeState, lease: HeldExecutionLease) =>
        endedAtTakeOf({ ...this.parts, isLook: true }, state, lease),
      announce: (resume: TreeResume | undefined, state: Tmt.TreeState) =>
        this.announce(ResumeReason.Expired, resume, state),
      drained: (state: Tmt.TreeState, held: HeldExecutionLease, planned: Tmt.PlannedPass) =>
        this.#movedOn(state, call, held, planned),
    };
    await expiredMove(this.parts, hooks, interrupted, call, taking);
  }

  /**
   * A root a resume of this instance moves. Any other root's holder is read from the store: a
   * holder waiting for remote children keeps its lease there, yielded (#516), so the take fails.
   */
  #isBusy(interrupted: InterruptedRun): boolean {
    return this.#resuming.has(interrupted.runId);
  }

  /** Tells the observers under the lease: a hook is of the pass it announces (#1894), so it cannot wait for that lease. */
  announce(reason: ResumeReason, resume: TreeResume | undefined, state: Tmt.TreeState) {
    const event = executionEventAt(state, this.parts.deps);
    const run = () => announceResume(this.parts.deps.observer, event, reason, resume);
    return inPassOf(treeOf(state), run);
  }

  /** The drain of a move that counts no death: one still owed is settled before the tree goes on (#1878). */
  async #movedOn(
    state: Tmt.TreeState,
    call: Tmt.TreeCall,
    lease: HeldExecutionLease,
    first: Tmt.PlannedPass,
  ): Promise<ExecutionOutput> {
    await orReleased(lease, () => owedDeathSettled(this.parts, treeOf(state), lease));
    return this.drained(state, call, lease, first);
  }

  /** The drain, in flight until its lease is released (what the graceful stop awaits, #367). */
  private drained(
    state: Tmt.TreeState,
    call: Tmt.TreeCall,
    lease: HeldExecutionLease,
    first: Tmt.PlannedPass,
  ): Promise<ExecutionOutput> {
    const leaving = this.#resuming.enter(state.runId);
    return this.parts.live.moving(
      inPassOf(treeOf(state), () =>
        drainTree(this.parts, this, { state, call }, { lease, first }),
      ).finally(leaving),
    );
  }
}

export const treeMovesOf = (parts: Tmt.TreeMoveParts): Tmt.TreeMoves => new TreeMover(parts);
