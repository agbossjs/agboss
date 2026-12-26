import { currentOutputOf, isEndedWithoutFinish } from "./current-output.js";
import { ExecutionStatus, type ExecutionOutput } from "./types.js";
import { StatusTrigger, ThreadStatus } from "../turns/index.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { orReleased } from "./lease-guard.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { ExecutionLeases } from "./execution-leases.js";
import { NotPausedError } from "../run/resume-agent.js";
import { runConfig } from "../run/paused.js";
import { parkedOutputOf } from "./parked-output.js";
import { pausedErrorOf } from "./paused-tree.js";

/**
 * The tree is paused from outside (#1341c, `app.pause`) while a business pause (`@ExternalTask`,
 * `@ToolApproval`) is open: `dual_paused`. Nothing but `app.unpause` moves it — an answer is refused,
 * an expiry is deferred, the sweep's wake of an answered pause waits — so an operator's freeze is
 * never undone by a timer or an answer. The mark is the lease row's, read from the database whatever
 * the coordination store says (D6).
 */

/**
 * Whether the tree is frozen: its fence row carries an operator's pause or the framework's hold (#1458, its
 * own slot) — nothing moves it, an answer, an expiry, a reminder or a reassignment included; a store that
 * fails rejects.
 */
export async function isExternallyPaused(
  leases: Pick<ExecutionLeases, "pauseOf">,
  tree: ExecutionTree,
): Promise<boolean> {
  const marks = await leases.pauseOf(tree);
  return marks.pause !== undefined || marks.hold !== undefined;
}

/**
 * A change to a pause of a tree the framework holds (#1458) is refused: `app.setPauseTimeout` and
 * `app.reassignPause` move nothing while the tree is held — the lift moves every deadline by the time held, and a
 * change made meanwhile would be shifted too (`ExecutionError.Held`).
 */
export async function assertNotHeld(
  leases: Pick<ExecutionLeases, "pauseOf"> | undefined,
  tree: ExecutionTree,
): Promise<void> {
  if (leases === undefined || (await leases.pauseOf(tree)).hold === undefined) return;
  throw new ExecutionError.Held({
    message:
      "the execution is held by the framework: its pauses change after an operator lifts the hold (app.liftHold)",
  });
}

/**
 * `app.resume` of an answer on a tree frozen from outside is refused before it is recorded
 * (`ExecutionError.ExternallyPaused`): stage 1 of the resume, so the pause stays open and the answer
 * can be given again once the operator unpauses.
 */
export async function assertNotExternallyPaused(
  leases: Pick<ExecutionLeases, "pauseOf"> | undefined,
  tree: ExecutionTree,
): Promise<void> {
  if (leases === undefined) return;
  const marks = await leases.pauseOf(tree);
  // the framework's hold (#1458): lifted by `app.liftHold`, never by `app.unpause`
  if (marks.hold !== undefined)
    throw new ExecutionError.Held({
      message:
        "the execution is held by the framework: an operator lifts the hold (app.liftHold), then answer its pause again",
    });
  if (marks.pause === undefined) return;
  throw new ExecutionError.ExternallyPaused({
    message:
      "the execution is paused from outside (app.pause): app.unpause(threadId) first, then answer its pause again",
  });
}

/**
 * A lease just taken for a tree frozen from outside (#1341c): nothing moves it. The answer that
 * brought the take — a channel's decision, an A2A or MCP answer — stays recorded (the pause
 * `Resolved`, never lost); the record its mark made `running` goes back to `paused`, so that no
 * recovery continues it and the sweep's wake (`answered-wake`) takes the answer once `app.unpause`
 * lifts the freeze — it resumes exactly once. The lease is released; `true` when the tree is frozen.
 *
 * A tree that ended without a finish is not frozen, though its fence row still carries the mark (#1609:
 * paused from outside, then cancelled or stopped, before a late resume had the lease): `false`, the lease
 * held, and the take goes on to the refusal of an ended tree (`refusedIfFailed`).
 */
export interface FrozenOptions {
  /** Pre-pass check inside `drain-passes.ts`: assert lease before writing/releasing, read output before release, preserve pause/hold metadata, and fall back to checkpoint output when no business pause is stored. */
  readonly isBeforePass?: boolean | undefined;
  /** Writes an unstarted first pass's Turn record and initial checkpoint before parking so `app.unpause` can continue it. */
  readonly parkFirst?: ((lease: HeldExecutionLease) => Promise<void>) | undefined;
  /** Already-fetched pause/hold marks so `pauseOf` is not read a second time. */
  readonly prefetchedMarks?: FreezeMarks | undefined;
}

export type FreezeMarks = Awaited<ReturnType<ExecutionLeases["pauseOf"]>>;

async function recordFrozen(
  parts: Pick<TreeMoveParts, "deps">,
  record: Awaited<ReturnType<TreeMoveParts["deps"]["turns"]["findByTenantIdAndRunId"]>>,
  marks: FreezeMarks,
): Promise<void> {
  if (record === undefined) return;
  const paused = { ...record, status: ExecutionRecordStatus.Paused };
  if (marks.hold === undefined)
    await parts.deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Running, paused);
  else
    await parts.deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Running, paused, {
      toStatus: ThreadStatus.Held,
      trigger: StatusTrigger.Hold,
    });
}

async function hasInitialCheckpoint(
  deps: Pick<TreeMoveParts["deps"], "pause">,
  state: TreeState,
): Promise<boolean> {
  const saver = deps.pause?.checkpointer;
  if (saver === undefined) return true;
  return (await saver.getTuple(runConfig(state.runId, state.tenantId))) !== undefined;
}

async function ensuredRecord(
  parts: Pick<TreeMoveParts, "deps">,
  state: TreeState,
  lease: HeldExecutionLease,
  record: Awaited<ReturnType<TreeMoveParts["deps"]["turns"]["findByTenantIdAndRunId"]>>,
  parkFirst?: FrozenOptions["parkFirst"],
) {
  if (parkFirst === undefined) return record;
  if (
    record !== undefined &&
    (await orReleased(lease, () => hasInitialCheckpoint(parts.deps, state)))
  )
    return record;
  await parkFirst(lease);
  return orReleased(lease, () =>
    parts.deps.turns.findByTenantIdAndRunId(state.tenantId, state.runId),
  );
}

async function frozenMarksWhileHeld<TOutput extends ExecutionOutput | undefined>(
  parts: Pick<TreeMoveParts, "deps" | "leases" | "paused">,
  state: TreeState,
  lease: HeldExecutionLease,
  options: FrozenOptions | undefined,
  readOutput: (marks: FreezeMarks) => Promise<TOutput>,
): Promise<{ readonly marks: FreezeMarks; readonly output: TOutput } | undefined> {
  const marks =
    options?.prefetchedMarks ??
    (await orReleased(lease, () => parts.leases.pauseOf(treeOf(state))));
  if (marks.pause === undefined && marks.hold === undefined) return undefined;
  const found = await orReleased(lease, () =>
    parts.deps.turns.findByTenantIdAndRunId(state.tenantId, state.runId),
  );
  if (isEndedWithoutFinish(found, state)) return undefined;
  let output: TOutput;
  try {
    if (options?.isBeforePass === true) lease.assertHeld();
    const record = await ensuredRecord(parts, state, lease, found, options?.parkFirst);
    await recordFrozen(parts, record, marks);
    output = await readOutput(marks);
  } finally {
    await lease.release();
  }
  return { marks, output };
}

function withFreezeMarks(output: ExecutionOutput, marks: FreezeMarks): ExecutionOutput {
  if (output.status !== ExecutionStatus.Paused) return output;
  const reason = marks.pause?.reason;
  const base = {
    ...output,
    isExternallyPaused: marks.pause !== undefined,
    ...(reason === undefined ? {} : { reason }),
  };
  return marks.hold === undefined ? base : { ...base, isHeld: true, holdReason: marks.hold.reason };
}

export async function heldWhileFrozen(
  parts: Pick<TreeMoveParts, "deps" | "leases">,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<boolean> {
  return (
    (await frozenMarksWhileHeld(
      parts as Pick<TreeMoveParts, "deps" | "leases" | "paused">,
      state,
      lease,
      undefined,
      // Stryker disable next-line ArrowFunction: equivalent: frozenMarksWhileHeld awaits readOutput and heldWhileFrozen discards it
      () => Promise.resolve(undefined),
    )) !== undefined
  );
}

/** `heldWhileFrozen` for a resume or pre-pass check: the output the tree rests with (still paused), or `undefined` when it is not frozen. */
export async function frozenOutputOf(
  parts: Pick<TreeMoveParts, "deps" | "leases" | "paused">,
  state: TreeState,
  lease: HeldExecutionLease,
  options?: FrozenOptions,
): Promise<ExecutionOutput | undefined> {
  if (options?.isBeforePass === true) {
    const frozen = await frozenMarksWhileHeld(parts, state, lease, options, async (marks) => {
      const output = await currentOrParkedOf(parts, state, marks);
      lease.assertHeld();
      return output;
    });
    return frozen === undefined ? undefined : withFreezeMarks(frozen.output, frozen.marks);
  }
  const frozen = await frozenMarksWhileHeld(
    parts,
    state,
    lease,
    options,
    // Stryker disable next-line ArrowFunction: equivalent: frozenMarksWhileHeld awaits readOutput and frozenOutputOf discards frozen.output
    () => Promise.resolve(undefined),
  );
  if (frozen === undefined) return undefined;
  const output = await currentOutputOf(parts.deps, parts.paused, state);
  const { hold } = await parts.leases.pauseOf(treeOf(state));
  return hold !== undefined && output.status === ExecutionStatus.Paused
    ? { ...output, isHeld: true, holdReason: hold.reason }
    : output;
}

async function currentOrParkedOf(
  parts: Pick<TreeMoveParts, "deps" | "paused">,
  state: TreeState,
  marks: FreezeMarks,
): Promise<ExecutionOutput> {
  try {
    return await currentOutputOf(parts.deps, parts.paused, state);
  } catch (error) {
    if (!(error instanceof NotPausedError)) throw error;
    return parkedOutputOf(parts.deps, state, pausedErrorOf(state.threadId, marks.pause?.reason));
  }
}
