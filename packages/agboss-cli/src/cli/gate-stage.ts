import type { DeferredItem } from "./check-approvals-source.js";
import type { CommandContext, CommandOutcome } from "./context.js";
import { problemsOf } from "./gate-problems.js";
import { CliError, EXIT_CODES, type CliErrorKind } from "./errors.js";
import { gateCheck, gateFailure, printGateProblems } from "./gate-check.js";
import type { Stop } from "./gate-stop.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/** The verdicts of `gate run`'s stages and the gate stage itself (#1464): each stage keeps its layer's own exit code. */

/** One stage's verdict. */
export interface StageReport {
  readonly stage: string;
  readonly status: "passed" | "failed";
  readonly exitCode: number;
}

export const passed = (stage: string): StageReport => ({ stage, status: "passed", exitCode: 0 });

export const failed = (stage: string, kind: CliErrorKind): StageReport => ({
  stage,
  status: "failed",
  exitCode: EXIT_CODES[kind],
});

/** What a stage this version does not run yet is told as. */
export const pendingWarning = (stage: string): string =>
  `[gate.stage-pending] ${stage} is not run by this version`;

/** `gate run`'s outcome: where it stopped and why. */
export function outcomeOf(
  trigger: Trigger,
  stages: readonly StageReport[],
  pending: readonly string[],
  stop?: Stop,
): CommandOutcome {
  return {
    result: {
      trigger,
      stages,
      pending,
      ...(stop === undefined
        ? {}
        : {
            failedStage: stop.failedStage,
            ...(stop.promoted === true ? { promoted: true } : {}),
            ...(stop.problems === undefined || stop.problems.length === 0
              ? {}
              : { problems: stop.problems }),
          }),
    },
    warnings: pending.map(pendingWarning),
    ...(stop === undefined ? {} : { failure: stop.failure }),
  };
}

/** What the gate stage came to: a stop, or what it checked (and, under `--pr`, what it left deferred). */
export type GateStopResult =
  | {
      readonly stages: readonly StageReport[];
      readonly stop: Stop;
      readonly ok?: undefined;
      readonly deferred?: readonly string[];
      readonly deferredItems?: readonly DeferredItem[];
    }
  | {
      readonly stages: readonly StageReport[];
      readonly stop?: undefined;
      readonly ok: string;
      readonly deferred: readonly string[];
      readonly deferredItems: readonly DeferredItem[];
    };

/** The gate stage: what the repository and the process say, after the earlier stages passed. */
export async function gateStop(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  before: readonly StageReport[],
  check: typeof gateCheck = gateCheck,
): Promise<GateStopResult> {
  const checked = await check(context, trigger, policy);
  if (checked.kind === "unassembled")
    return {
      stages: [...before, failed("gate", "language")],
      stop: {
        failure: new CliError(
          "language",
          "check.failed",
          `${String(checked.problems.length)} problem(s) in ${checked.file}`,
        ),
        failedStage: "language",
        problems: problemsOf(checked.problems),
      },
    };
  if (checked.problems.length === 0)
    return {
      stages: [...before, passed("gate")],
      ok: checked.checks.join(", "),
      deferred: checked.deferred,
      deferredItems: checked.deferredItems,
    };
  printGateProblems(context, checked.problems);
  const stage = checked.failedStage ?? "gate";
  return {
    stages: [...before, failed(stage, "gate")],
    stop: {
      failure: gateFailure(checked.problems.length, stage),
      failedStage: stage,
      problems: problemsOf(checked.problems),
    },
    deferred: checked.deferred,
    deferredItems: checked.deferredItems,
  };
}
