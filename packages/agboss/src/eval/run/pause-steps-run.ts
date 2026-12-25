import { SystemClock } from "../../infrastructure/clock.js";
import type { ExecutionOutput, PausedExecutionOutput } from "../../app/types.js";
import { withPauseAnswers } from "../../app/result.js";
import { ExecutionStatus } from "../../app/types.js";
import { nameOf } from "../../components/name-of.js";
import { PauseKind, type PendingPause } from "../../pause/index.js";
import { PauseRespondent } from "../../pause/respondent.js";
import { PauseStatus } from "../../infrastructure/pause-record.js";
import { ms, seconds } from "../../units/index.js";
import type { EvalReassign, EvalPassTime } from "../suite/pause-steps.js";
import type { SuiteRunParts } from "./case-run.js";
import type { Ending } from "./attempt-time.js";

/**
 * The steps of a turn's script that are no answer (#886): time passing on the attempt's business clock
 * and a reassignment. Each leaves the turn where the workflow's own path put it — paused again, finished,
 * failed — and says so as the output its next step reads.
 */

/** A step the run cannot play: the script is wrong, not the workflow (`code` as a run's error). */
export class EvalScriptError extends Error {
  override readonly name = "EvalScriptError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** How often, in real time, the attempt looks for the ending a passed deadline caused, and for how long. */
const LOOK_EVERY = ms(10);
const LOOK_FOR = seconds(5);
/** The sweep that expires pauses runs every 5 s of business time: a deadline passed is looked at within one. */
const SWEEP = seconds(5);
const REAL_TIME = new SystemClock();

/** What every output of an execution carries, whatever its status. */
const baseOf = (output: ExecutionOutput) => ({
  threadId: output.threadId,
  tenantId: output.tenantId,
  executionId: output.executionId,
  path: output.path,
  spend: output.spend,
  launches: output.launches,
  children: output.children,
  handledErrors: output.handledErrors,
  compensations: output.compensations,
  toolCalls: output.toolCalls,
  retrievals: output.retrievals,
  ...(output.record === undefined ? {} : { record: output.record }),
});

/** The pauses the execution waits for now, from the application's own listing. */
async function pendingOf(
  parts: SuiteRunParts,
  paused: ExecutionOutput,
): Promise<readonly PendingPause[]> {
  const page = await parts.app.listPauses({
    tenantId: paused.tenantId,
    status: PauseStatus.Pending,
    includePauseIds: true,
  });
  return page.items
    .filter((found) => found.rootExecutionId === paused.executionId)
    .flatMap((found): PendingPause[] => {
      // as `result.pending` shows it: a delegated pause's id is only its channel's
      const { kind, toolCall, pauseId, ...others } = found;
      const rest = found.respondent === PauseRespondent.Delegate ? others : { ...others, pauseId };
      if (kind === PauseKind.ExternalTask) return [{ ...rest, kind }];
      return toolCall === undefined ? [] : [{ ...rest, kind, toolCall }];
    });
}

/** The output of an execution that waits again, with the pauses it waits for now. */
async function pausedAgain(
  parts: SuiteRunParts,
  before: PausedExecutionOutput,
): Promise<PausedExecutionOutput> {
  return { ...before, pending: await pendingOf(parts, before) };
}

/**
 * What an ending is, as the output of the execution it ended; `failed` is the run's error, not an output.
 * `before` is what the execution did up to its last pass: the calls made after the deadline are in it.
 */
function outputOf(
  ending: Exclude<Ending, { readonly kind: "failed" | "paused" }>,
  before: ExecutionOutput,
): ExecutionOutput {
  // the pass that ended the execution gave its whole output: the real values, not the event's masked ones
  if (before.status === ExecutionStatus.Finished) return before;
  const base = { ...baseOf(before), ...("spend" in ending ? { spend: ending.spend } : {}) };
  if (ending.kind === "finished")
    return {
      ...base,
      status: ExecutionStatus.Finished,
      finish: ending.finish,
      output: ending.output,
      pending: [],
    };
  const status = ending.kind === "cancelled" ? ExecutionStatus.Cancelled : ExecutionStatus.Stopped;
  return { ...base, status, pending: [], reason: ending.reason };
}

/** The output of the turn after the time passed, or the error the passed deadline failed it with. */
export type AfterTime =
  { readonly output: ExecutionOutput } | { readonly error: Error; readonly output?: undefined };

/** Whether a pause of the execution has its deadline at or before `at`. */
async function isDue(parts: SuiteRunParts, paused: ExecutionOutput, at: Date): Promise<boolean> {
  const due = await parts.app.listPauses({
    tenantId: paused.tenantId,
    status: PauseStatus.Pending,
    expiringBefore: at,
  });
  return due.items.some((found) => found.rootExecutionId === paused.executionId);
}

/** Waits, in real time and for a moment, for the ending a deadline caused; `undefined` when none came. */
async function awaitedEnding(
  time: NonNullable<SuiteRunParts["time"]>,
  paused: ExecutionOutput,
  after: number,
): Promise<Ending | undefined> {
  for (let waited = 0; waited < LOOK_FOR; waited += LOOK_EVERY) {
    const ending = time.endings.since(paused.executionId, after);
    if (ending !== undefined) return ending;
    await REAL_TIME.sleep(LOOK_EVERY);
  }
  return undefined;
}

/** The ending the passed deadline caused: waited for between the sweep's ticks, which the clock gives; none = none came. */
async function endingAfter(
  time: NonNullable<SuiteRunParts["time"]>,
  paused: ExecutionOutput,
  after: number,
): Promise<Ending | undefined> {
  // the sweep that expires a due pause runs on a tick of the business clock: give it ticks until it has
  for (let tick = 0; tick < 3; tick += 1) {
    const ending = await awaitedEnding(time, paused, after);
    if (ending !== undefined) return ending;
    await time.clock.advance(SWEEP);
  }
  return undefined;
}

const noOutcome = (what: string): EvalScriptError =>
  new EvalScriptError("eval.time-no-outcome", what);

/** The output the passed time left: the ending's own, or the pauses the execution waits at now. */
async function outputAfter(
  parts: SuiteRunParts,
  paused: PausedExecutionOutput,
  ending: Exclude<Ending, { readonly kind: "failed" }> | undefined,
  passed: ExecutionOutput | undefined,
): Promise<ExecutionOutput> {
  const now = passed === undefined ? paused : await withPauseAnswers(passed, parts.deps);
  if (ending === undefined || ending.kind === "paused")
    return pausedAgain(parts, now.status === ExecutionStatus.Paused ? now : paused);
  if (ending.kind === "finished" && now.status !== ExecutionStatus.Finished)
    throw noOutcome("the execution finished after a deadline, and what it did there is not known");
  return outputOf(ending, now);
}

/**
 * Time passes (`passTime`): the business clock jumps, every timer due within it fires, and the execution
 * is read again — finished, failed or paused again with its pauses now. No real time passes but what the
 * work that wakes needs; the runtime's clock (leases, rate limits, timeouts) does not move.
 */
export async function afterTimePassed(
  parts: SuiteRunParts,
  paused: PausedExecutionOutput,
  step: EvalPassTime,
): Promise<AfterTime> {
  const { time } = parts;
  if (time === undefined)
    throw new EvalScriptError(
      "eval.time-not-scriptable",
      "passTime needs the attempt's own business clock: the suite ran with isolateAttempts off",
    );
  const after = time.endings.heard;
  await time.clock.advance(step.passTime);
  const mustEnd = await isDue(parts, paused, time.clock.now());
  const ending = mustEnd
    ? await endingAfter(time, paused, after)
    : time.endings.since(paused.executionId, after);
  if (mustEnd && ending === undefined)
    throw noOutcome("a pause's deadline passed, and the execution neither moved on nor ended");
  if (ending?.kind === "failed") return { error: ending.error };
  // the pass the deadline started returned to nobody: its output holds the calls made after the deadline
  const passed = time.endings.passSince(paused.executionId, after);
  return { output: await outputAfter(parts, paused, ending, passed) };
}

/** Moves the open pause of the step's target, then reads what the execution waits for. */
export async function afterReassigned(
  parts: SuiteRunParts,
  paused: PausedExecutionOutput,
  step: EvalReassign,
): Promise<PausedExecutionOutput> {
  const target = nameOf(step.target);
  // the operator's side: a delegated pause's id is shown to it, though `result.pending` hides it
  const listed = await parts.app.listPauses({
    tenantId: paused.tenantId,
    status: PauseStatus.Pending,
    target: step.target,
    includePauseIds: true,
  });
  const found = listed.items.find((one) => one.rootExecutionId === paused.executionId);
  if (found?.pauseId === undefined)
    throw new EvalScriptError(
      "eval.pause-not-open",
      `no open pause of ${target} to reassign: ${
        paused.pending.map((one) => one.target).join(", ") || "none is pending"
      }`,
    );
  const { to, actor, ...moved } = step.reassign;
  await parts.app.reassignPause(
    { pauseId: found.pauseId, ...moved, ...(to === undefined ? {} : { target: to }) },
    actor === undefined ? { tenantId: paused.tenantId } : { tenantId: paused.tenantId, actor },
  );
  return pausedAgain(parts, paused);
}
