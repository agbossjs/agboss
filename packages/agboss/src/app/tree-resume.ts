import type * as LostPassesAtTake from "./lost-passes-at-take.js";
import type { AppDeps } from "./app-deps.js";
import { executionEventAt } from "./run-events.js";
import type { TreeState } from "./tree-move-types.js";
import { treeOf } from "./tree-ends.js";
import { inPassOf } from "../flow/runtime/outside-step.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { pauseKeyOf } from "../infrastructure/pause-record.js";
import { ResumeReason } from "../core/observability.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import type { ExecutionObserverManager } from "../core/observer-manager.js";
import type { ExecutionEvent } from "../flow/observers/execution-event.js";
import { readingGraphOf } from "../run/run-budgets.js";
import { treeResumeOf, type TreeResume } from "../run/resume-map.js";
import { waitingInterruptsOf } from "../run/waiting-pauses.js";
import type { AgentExecutionDeps } from "../run/types.js";

/**
 * What a tree's lease holder continues it with (#267 S35, Q58): the answers its waiting pauses have
 * now — read from the shared stores, so it holds whichever instance or call recorded them.
 */

/** A tree as its stores key it: its tenant and its root execution (the run). */
export interface TreeRun {
  readonly tenantId: string;
  readonly runId: string;
}

/** The tree's resume now; `undefined` when none of its waiting pauses has an answer. */
export async function treeResumeNow(
  deps: AgentExecutionDeps<string>,
  tree: TreeRun,
  passed?: ReadonlySet<string>,
): Promise<TreeResume | undefined> {
  if (deps.pause === undefined) return undefined;
  const interrupts = await waitingInterruptsOf(readingGraphOf(deps), tree);
  if (interrupts.length === 0) return undefined;
  const records = await deps.pause.pauses.findAllByTenantIdAndRootExecutionId(
    tree.tenantId,
    tree.runId,
  );
  return treeResumeOf(interrupts, records, passed);
}

/**
 * Marks the pauses a pass took `Taken`, once their steps are stored (the pass returned). After a pass that rests, one whose
 * interrupt still waits was given to no step: it stays `Resolved`, and the log says so — a pause marked `Taken` that nothing
 * took would leave the run paused for ever, with nothing left to answer. `true` when the pass moved none of its answers: the
 * next one could only repeat it, and is not made (`drain-passes.ts` holds the tree). After one that moved some, the rest is
 * given to a later pass (`answered-wake.ts`).
 */
export async function markTaken(
  deps: AgentExecutionDeps<string>,
  resume: TreeResume,
  rests: boolean,
): Promise<boolean> {
  const [first] = resume.taken;
  if (first === undefined) return false;
  const tree = { tenantId: first.tenantId, runId: first.rootExecutionId };
  const left = rests ? await treeResumeNow(deps, tree) : undefined;
  // a step marks what it takes itself: only what is still `Resolved` reached none
  const untaken = new Set(left?.taken.map((pause) => pause.pauseId));
  for (const { tenantId, pauseId, step } of resume.taken) {
    if (!untaken.has(pauseId)) {
      await deps.pause?.pauses.markTakenByTenantIdAndPauseId(tenantId, pauseId);
      continue;
    }
    // by its key: a pause's id is the right to answer it
    const text = `an answer for ${step} of execution ${tree.runId} reached no step: it stays recorded (pauseKey ${pauseKeyOf(tenantId, pauseId)})`;
    deps.log?.warn("pause.answer-not-taken", text, { executionId: tree.runId, tenantId });
  }
  const isUnmoved = resume.pauseIds.every((id) => left?.pauseIds.includes(id) === true);
  return isUnmoved && resume.taken.every((pause) => untaken.has(pause.pauseId));
}

/** One `onExecutionResume` event as `announceResume` tells it. */
interface Told {
  readonly reason: ResumeReason;
  readonly decision: unknown;
  readonly actor: PauseActor | undefined;
}

const toldWithout = (reason: ResumeReason): Told => ({
  reason,
  decision: undefined,
  actor: undefined,
});

/**
 * The events a pass is announced with: one per decision it takes, with its own reason — an answer
 * `Answered`, an expiry's decision `Expired` — and its `actor` (#267 AC4); a recovery or an
 * expiry that takes none says so once (#941, V1: a pass whose pauses closed without an answer still
 * announces); a pass that takes an expiry that failed its step and no decision of an expiry says
 * `Expired` once more. A pass that only withdraws pauses is announced by nothing.
 */
function resumesToTell(reason: ResumeReason, resume: TreeResume | undefined): readonly Told[] {
  const decisions = resume?.decisions ?? [];
  const isNamed = reason === ResumeReason.Recovered || reason === ResumeReason.Expired;
  if (decisions.length === 0 && isNamed) return [toldWithout(reason)];
  // a recovery stays one reason for what it takes; any other pass says why each decision was taken
  const told = decisions.map((decision, index): Told => ({
    reason: reason === ResumeReason.Recovered ? reason : (resume?.reasons[index] ?? reason),
    decision,
    actor: resume?.actors[index],
  }));
  const hasExpiry = told.some((one) => one.reason === ResumeReason.Expired);
  const isExpiryMissing = resume?.hasUnansweredExpiry === true && !hasExpiry;
  return isExpiryMissing ? [...told, toldWithout(ResumeReason.Expired)] : told;
}

/** Announces a pass (`onExecutionResume`, once per event of `resumesToTell`). */
export async function announceResume(
  observer: ExecutionObserverManager,
  event: ExecutionEvent,
  reason: ResumeReason,
  resume: TreeResume | undefined,
): Promise<void> {
  for (const told of resumesToTell(reason, resume)) {
    await observer.onExecutionResume({ ...event, ...told });
  }
}

/** Announces that an operator's pause was lifted, with the reason given: a hook of the pass it announces (#1894), so it cannot wait for its lease. */
export const announceUnpause = async (
  deps: AppDeps,
  state: TreeState,
  unpauseReason: string | undefined,
): Promise<void> =>
  inPassOf(treeOf(state), async () =>
    deps.observer.onExecutionResume({
      ...executionEventAt(state, deps),
      reason: ResumeReason.Unpaused,
      decision: undefined,
      actor: undefined,
      ...(unpauseReason === undefined ? {} : { unpauseReason }),
    }),
  );

/** `call` with the passes a takeover's previous holders lost (#853), its reader loaded on first use. */
export const callWithLostPasses: typeof LostPassesAtTake.callWithLostPasses = async (...args) =>
  (await lazyLoad(import("./lost-passes-at-take.js"))).callWithLostPasses(...args);
