import type { PauseRecord } from "../infrastructure/pause-record.js";
import { ResumeReason } from "../core/observability.js";
import { currentOutputOf, refusedIfFailed } from "./current-output.js";
import { endedAtTakeOf } from "./take-end.js";
import { treeOf } from "./tree-ends.js";
import { callWithLostPasses } from "./tree-resume.js";
import { heldUnread } from "./takeover-hold.js";
import { orReleased } from "./lease-guard.js";
import { plannedOrHeld } from "./planned-or-held.js";
import { recoveryTakeOf, resumeTakeOf } from "./recovery-take.js";
import { takenPassOf } from "./recovery-pass.js";
import type { RecordedAnswer } from "./resume.js";
import type { TreeCall, TreeMoveParts, TreeState } from "./tree-move-types.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import type { ExecutionOutput } from "./types.js";
import type { TreeResume } from "../run/resume-map.js";
import type { PlannedPass } from "./tree-move-types.js";

export type { recoveryTakeOf };

/** Holds the lease for a recorded answer, validates state, plans, and hands off to `moveOn`. */
export async function takeAndMoveResume(
  parts: TreeMoveParts,
  hooks: {
    readonly isAdmitted: (
      state: TreeState,
      lease: HeldExecutionLease,
      pauses?: readonly Pick<PauseRecord, "workflow" | "nodeId">[],
    ) => Promise<boolean>;
    readonly announce: (
      reason: ResumeReason,
      resume: TreeResume | undefined,
      state: TreeState,
    ) => Promise<void>;
    readonly moveOn: (
      state: TreeState,
      call: TreeCall,
      lease: HeldExecutionLease,
      first: PlannedPass,
    ) => Promise<ExecutionOutput>;
  },
  state: TreeState,
  given: TreeCall,
  run: RecordedAnswer["run"],
  pauseId: string,
): Promise<ExecutionOutput> {
  const { deps, paused, leases } = parts;
  const take = resumeTakeOf(deps.pause, state);
  const lease = await leases.hold(treeOf(state), given.signal, take);
  const ended = await endedAtTakeOf(parts, state, lease);
  if (ended instanceof Error) throw ended;
  if (ended !== undefined) return ended;
  await refusedIfFailed(parts, state, { lease, pauseId });
  const unread = await heldUnread(parts, state, lease);
  if (unread !== undefined) return unread;
  const call = await orReleased(lease, () => callWithLostPasses(parts, state, given));
  const plan = () => takenPassOf(parts, state, call, run, lease);
  const { held, planned: next } = await plannedOrHeld(parts, state, lease, plan);
  if (held !== undefined) return held;
  if (
    next === undefined ||
    (run !== undefined && !(await hooks.isAdmitted(state, lease, next.planned.resume?.taken)))
  ) {
    await lease.release();
    return await currentOutputOf(deps, paused, state);
  }
  await orReleased(lease, async () => lease.reading?.read());
  await orReleased(lease, () => hooks.announce(next.reason, next.planned.resume, state));
  return await hooks.moveOn(state, call, lease, next.planned);
}
