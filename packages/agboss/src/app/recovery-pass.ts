import { ExecutionStatus, type ExecutionOutput } from "./types.js";
import type { TurnStore } from "../turns/index.js";
import type { PausedExecution } from "./paused-runs.js";
import { continueAgent, type InterruptedRun } from "../run/continue-agent.js";
import { NotPausedError, resumeAgent } from "../run/resume-agent.js";
import { runningOutcome } from "../run/execute.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import type { TreeResume } from "../run/resume-map.js";
import { runOptionsOf } from "./live-runs.js";
import { ResumeReason } from "../core/observability.js";
import type {
  AnsweredPass,
  PlannedPass,
  TreeCall,
  TreeMoveParts,
  TreePass,
  TreeState,
} from "./tree-move-types.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { readingGraphOf } from "../run/run-budgets.js";
import { waitingInterruptsOf } from "../run/waiting-pauses.js";
import { callWithLostPasses, treeResumeNow, untakenOf } from "./tree-resume.js";
import type { TakeoverFacts } from "../tracing/takeover-link.js";
import { resumeOriginOf } from "../tracing/pause-links.js";
import { systemClock } from "../infrastructure/clock.js";

/** How recovery continues an interrupted tree: the pass, and the answers it takes (if any). */
export interface RecoveryPass {
  readonly pass: TreePass;
  readonly resume?: TreeResume;
}

/**
 * The pass of an interrupted tree whose lease recovery holds (#265 S30): its resolved pauses first —
 * the decisions resumes recorded before the tree stopped (#267) — else from its last checkpoint.
 * `undefined` when its record is no longer `running` (it ended between the listing and the lease), or an answer does not fit this build.
 */
export async function recoveryPassOf(
  parts: Pick<TreeMoveParts, "deps" | "paused" | "auditLog" | "answerFit">,
  interrupted: InterruptedRun,
  given: TreeCall,
  takeover?: TakeoverFacts,
): Promise<RecoveryPass | undefined> {
  const { deps, paused } = parts;
  if (await recordEndedOf(deps.turns, interrupted.turnId)()) return undefined;
  // its first pass runs again what the tree's earlier holders lost (#853)
  const call = await callWithLostPasses(parts, interrupted, given);
  const stored = await paused.find(interrupted, { runId: interrupted.runId });
  const resume = await treeResumeNow(deps, interrupted);
  if (resume !== undefined && stored?.run.runId === interrupted.runId) {
    // an answer of another build's form: the tree stays `running` for one that can use it (#1614)
    if (parts.answerFit?.isAnyLeft(resume) === true) return undefined;
    return { resume, pass: resumePassOf(deps, { ...interrupted, stored, resume }, call) };
  }
  return {
    pass: (moving, signal) =>
      continueAgent(interrupted, moving, { ...runOptionsOf(call, signal), takeover }),
  };
}

/**
 * The pass of a tree a resume took the lease of and found no answer to take (#1098): when nothing
 * of it waits — no open interrupt, at any depth — and its record still runs, it was left mid-pass:
 * its holder lost the tree after a task's writes and before the checkpoint after them, the answer
 * this resume recorded among those writes. The resume holds the lease, so it continues the tree as
 * recovery would (`continueAgent`: the saved writes applied, the rest run once) and reports where
 * it got. `undefined` when the tree waits at a pause or its record ended: where it is now is read.
 */
export async function stalledPassOf(
  deps: TreeMoveParts["deps"],
  state: TreeState,
  call: TreeCall,
): Promise<RecoveryPass | undefined> {
  const record = await deps.turns.findByTenantIdAndRunId(state.tenantId, state.runId);
  if (record?.status !== ExecutionRecordStatus.Running) return undefined;
  if ((await waitingInterruptsOf(readingGraphOf(deps), state)).length > 0) return undefined;
  const interrupted = { ...state, turnId: record.id };
  return {
    pass: (moving, signal) => continueAgent(interrupted, moving, runOptionsOf(call, signal)),
  };
}

/**
 * Whether a root's record no longer runs (#520): its tree ended between the sweep's listing and a
 * take of its lease — `LeaseTake.isOver` of the sweep's takes.
 */
export const recordEndedOf =
  (turns: Pick<TurnStore, "byIds">, turnId: string) => async (): Promise<boolean> =>
    (await turns.byIds([turnId]))[0]?.status !== "running";

/**
 * The pass that continues a paused tree with the answers of its pauses. A child left in the queue for a build that can use its answer
 * (#1614) may take it and end between the plan of this pass and the pass: nothing waits then, and the tree goes on from its checkpoint,
 * where it reads the child's end.
 */
export const resumePassOf =
  (
    deps: TreeMoveParts["deps"],
    at: {
      readonly stored: PausedExecution;
      readonly resume: TreeResume;
      readonly startedVersion: string;
    },
    call: TreeCall,
  ): TreePass =>
  async (moving, signal) => {
    const { stored, resume, startedVersion } = at;
    const options = runOptionsOf(call, signal);
    // a trace of its own, linked to the steps that paused (#1611)
    const traceOrigin = resumeOriginOf(resume.taken, nowOf(deps)(), options.traceOrigin);
    try {
      return await resumeAgent(stored.run, resume, moving, { ...options, traceOrigin });
    } catch (error) {
      const isTakenBelow =
        error instanceof NotPausedError && (await untakenOf(deps, resume)).length === 0;
      if (!isTakenBelow) throw error;
      return continueAgent({ ...stored.run, startedVersion }, moving, options);
    }
  };

/** The business time of the application: what a pause's wait is counted on (#1611). */
const nowOf =
  (deps: Pick<TreeMoveParts["deps"], "businessClock" | "clock">): (() => Date) =>
  () =>
    (deps.businessClock ?? deps.clock ?? systemClock).now();

/** How many calls of this instance move each root now (a count: two resumes may wait at once). */
export class RootCalls {
  readonly #calls = new Map<string, number>();

  has(rootExecutionId: string): boolean {
    return this.#calls.has(rootExecutionId);
  }

  /** Counts one more call; the returned function counts it out. */
  enter(rootExecutionId: string): () => void {
    this.#calls.set(rootExecutionId, (this.#calls.get(rootExecutionId) ?? 0) + 1);
    return () => {
      const left = (this.#calls.get(rootExecutionId) ?? 1) - 1;
      if (left === 0) this.#calls.delete(rootExecutionId);
      else this.#calls.set(rootExecutionId, left);
    };
  }
}

/** The answers recorded for the tree now and its stored rest; `undefined` when it has none (or rests no more). */
async function answeredRunOf(
  parts: Pick<TreeMoveParts, "deps" | "paused">,
  state: TreeState,
  passed?: ReadonlySet<string>,
): Promise<{ readonly resume: TreeResume; readonly stored: PausedExecution } | undefined> {
  const { deps, paused } = parts;
  const resume = await treeResumeNow(deps, state, passed);
  if (resume === undefined) return undefined;
  const stored = await paused.find(state, { runId: state.runId });
  if (stored?.run.runId !== state.runId) return undefined;
  return { resume, stored };
}

/**
 * The tree has work again: its record `running` before anything moves it (#1187, #850's order) —
 * a drain that rested (its pass wrote `paused`) and goes on with an answer recorded meanwhile,
 * killed in that pass, leaves a record recovery continues, never a `paused` root beside an answer it
 * took. A compare-and-set from `paused`: its caller holds the lease.
 */
async function markedRunning(
  deps: Pick<TreeMoveParts["deps"], "turns">,
  stored: PausedExecution,
): Promise<boolean> {
  const { run } = stored;
  const outcome = runningOutcome(run.path, run.cost.totalUsd);
  return deps.turns.completeIfStatus(run.turnId, ExecutionRecordStatus.Paused, outcome);
}

/** The rest of a tree whose answers no worker of a child took (#1614): it has work all the same, so its record is `running` again. */
export async function restedLeft(
  parts: TreeMoveParts,
  state: TreeState,
  result: ExecutionOutput,
  hasWorkBelow: boolean,
): Promise<void> {
  if (!hasWorkBelow || result.status !== ExecutionStatus.Paused) return;
  await parts.answerFit?.leftBelow(state);
  const stored = await parts.paused.find(state);
  if (stored?.run.runId === state.runId) await markedRunning(parts.deps, stored);
}

/** An answer of the tree does not fit this build's form (#1614): nothing is taken, and its record is `running` for a build that can. */
export const LEFT = "left";

/** `planned`, with an answer left to another build as what it is to this one: no pass. */
export const unlessLeft = <T>(planned: T | typeof LEFT): T | undefined =>
  planned === LEFT ? undefined : planned;

/**
 * The pass that takes the tree's recorded answers now (`answeredRunOf`); `undefined` when it has
 * none, `LEFT` when one does not fit this build. `isMarking`: the record is marked `running` first (`markedRunning`, under the lease the
 * caller holds, a compare-and-set from `paused`) — the drain's pass after its rest, and a resume's
 * take (#1179); an expiry marked it first, under the lease (`expiredPassOf`).
 */
export async function answeredPassOf(
  parts: TreeMoveParts,
  state: TreeState,
  call: TreeCall,
  passed?: ReadonlySet<string>,
  isMarking = false,
): Promise<AnsweredPass | typeof LEFT | undefined> {
  const answered = await answeredRunOf(parts, state, passed);
  if (answered === undefined) return undefined;
  const isLeft = parts.answerFit?.isAnyLeft(answered.resume) === true;
  // left at a rest, the tree has work all the same: another build's recovery finds it by its `running` record
  if (isMarking || isLeft) await markedRunning(parts.deps, answered.stored);
  if (isLeft) return LEFT;
  return {
    resume: answered.resume,
    pass: resumePassOf(parts.deps, { ...state, ...answered }, call),
  };
}

/**
 * The pass a resume holding the lease runs: the answers recorded and not yet taken; else, when its
 * holder lost the tree mid-pass after the writes that took this answer (#1098), the pass that moves
 * it on from its checkpoint; `undefined` when the tree rests or ended (where it is is read), or an answer is left to another build.
 */
export async function takenPassOf(
  parts: TreeMoveParts,
  state: TreeState,
  call: TreeCall,
  /** The run the build was judged on when the answer was recorded; none: it is judged here, when there is a pass to run (#1925). */
  judged: unknown,
  /** The lease the stamp is written under (#1614). */
  lease?: HeldExecutionLease,
): Promise<{ readonly reason: ResumeReason; readonly planned: PlannedPass } | undefined> {
  // under the lease it holds: marked `running` only when an answer is there to take, from `paused`
  // only (#1179: a mark made before the lease could land on the rest of the holder that took it)
  const answered = await answeredPassOf(parts, state, call, undefined, true);
  if (answered === LEFT) return undefined;
  const planned = answered ?? (await stalledPassOf(parts.deps, state, call));
  if (planned === undefined) return undefined;
  // refused, the record stays `running`: the recovery of a build that may continue the tree takes the recorded answer
  if (judged === undefined) await parts.admitAnswered?.(state, lease, answered?.resume.taken);
  const reason = answered === undefined ? ResumeReason.Recovered : ResumeReason.Answered;
  return { reason, planned };
}
