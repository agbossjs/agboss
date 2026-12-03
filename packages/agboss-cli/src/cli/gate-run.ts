import { languageCheck, type LanguageCheck } from "./check-language.js";
import { warningText, type CheckProblem } from "./check-problems.js";
import type { CommandContext, CommandOutcome } from "./context.js";
import { CliError, EXIT_CODES, type CliErrorKind } from "./errors.js";
import { gateCheck, gateFailure, printGateProblems } from "./gate-check.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/**
 * `agboss gate run <trigger>` (#1464, decision 26): the one CI entry point. It runs the stages the
 * trigger declares, fail-fast, in one process, in a fixed order — `check` (language) → `gate check`
 * today; compatibility, supply-chain, tests, eval and build & attest are stages later waves add —
 * and keeps each layer's own exit code, so CI tells from the code alone which layer failed (AC4):
 * 3 language · 6 compatibility · 7 gate · 5 and 8 eval. It accepts no report committed to the
 * repository as evidence: every stage is computed here.
 */

/** One stage's verdict. */
export interface StageReport {
  readonly stage: string;
  readonly status: "passed" | "failed";
  readonly exitCode: number;
}

/** A stage of the gate this version does not run yet, and when the policy asks for it. */
const UNRUN_STAGES: readonly {
  readonly stage: string;
  readonly isAsked: (policy: GatesPolicy, trigger: Trigger) => boolean;
}[] = [
  { stage: "supply-chain", isAsked: (_, trigger) => isProtected(trigger) },
  {
    stage: "tests",
    isAsked: (policy, trigger) =>
      policy.tests !== undefined || policy.gates?.[trigger]?.tests !== undefined,
  },
  { stage: "eval", isAsked: (policy, trigger) => policy.gates?.[trigger]?.eval !== undefined },
  {
    stage: "build",
    isAsked: (policy, trigger) => isProtected(trigger) && policy.build !== undefined,
  },
  { stage: "attest", isAsked: (policy, trigger) => policy.gates?.[trigger]?.attest !== undefined },
];

/** A protected ref or a release: the triggers whose attestation and provenance are not optional. */
const isProtected = (trigger: Trigger): boolean => trigger === "protected" || trigger === "release";

/**
 * The stages the policy and the trigger ask for that this version of the CLI does not run yet: each
 * lands with its wave (#997 tests, #864 eval, #1461 build & attest, #1485 supply-chain) and is named
 * here, never silently passed.
 */
export const pendingStagesOf = (policy: GatesPolicy, trigger: Trigger): readonly string[] =>
  UNRUN_STAGES.filter((one) => one.isAsked(policy, trigger)).map((one) => one.stage);

const passed = (stage: string): StageReport => ({ stage, status: "passed", exitCode: 0 });

const failed = (stage: string, kind: CliErrorKind): StageReport => ({
  stage,
  status: "failed",
  exitCode: EXIT_CODES[kind],
});

/** A warning the policy promoted to an error, as a line. */
const promotedText = (warning: CheckProblem): string =>
  warningText(warning).replace("warning:", "error (warning promoted by gates.yaml):");

/** `gate run`'s outcome: where it stopped and why. */
function outcomeOf(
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
          }),
    },
    warnings: pending.map((stage) => `[gate.stage-pending] ${stage} is not run by this version`),
    ...(stop === undefined ? {} : { failure: stop.failure }),
  };
}

/** Where `gate run` stopped and why. */
interface Stop {
  readonly failure: CliError;
  readonly failedStage: string;
  readonly promoted?: boolean;
}

/** The language stage: an error stops the run with exit 3, a warning the policy promotes with exit 7. */
function languageStop(
  context: CommandContext,
  language: LanguageCheck,
  policy: GatesPolicy,
): Stop | undefined {
  if (language.problems.length > 0) {
    language.problems.forEach((problem) => {
      context.say(`${problem.file} ${problem.code} ${problem.message}`);
    });
    return {
      failure: new CliError(
        "language",
        "check.failed",
        `${String(language.problems.length)} problem(s) in ${language.file}`,
      ),
      failedStage: "language",
    };
  }
  if (language.warnings.length === 0 || policy.language?.warnings !== "error") return undefined;
  language.warnings.forEach((warning) => {
    context.say(promotedText(warning));
  });
  return {
    failure: new CliError(
      "gate",
      "gate.warnings-promoted",
      `${String(language.warnings.length)} warning(s) of the language, an error under language: { warnings: error } in gates.yaml`,
    ),
    failedStage: "language",
    promoted: true,
  };
}

/** The gate stage: what the repository and the process say, after the language passed. */
async function gateStop(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
): Promise<{
  readonly stages: readonly StageReport[];
  readonly stop?: Stop;
  readonly ok?: string;
}> {
  const checked = await gateCheck(context, trigger, policy);
  if (checked.kind === "unassembled")
    return {
      stages: [passed("language"), failed("gate", "language")],
      stop: {
        failure: new CliError(
          "language",
          "check.failed",
          `${String(checked.problems.length)} problem(s) in ${checked.file}`,
        ),
        failedStage: "language",
      },
    };
  if (checked.problems.length === 0)
    return { stages: [passed("language"), passed("gate")], ok: checked.checks.join(", ") };
  printGateProblems(context, checked.problems);
  const stage = checked.failedStage ?? "gate";
  return {
    stages: [passed("language"), failed(stage, "gate")],
    stop: { failure: gateFailure(checked.problems.length, stage), failedStage: stage },
  };
}

/** Runs the trigger's stages of the policy in order, stopping at the first that fails. */
export async function gateRun(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
): Promise<CommandOutcome> {
  const pending = pendingStagesOf(policy, trigger);
  const language = await languageCheck(context);
  const stopped = languageStop(context, language, policy);
  if (stopped !== undefined) {
    const kind = stopped.failure.kind;
    return outcomeOf(trigger, [failed("language", kind)], pending, stopped);
  }
  const { stages, stop, ok } = await gateStop(context, trigger, policy);
  if (ok !== undefined) context.say(`ok: gate run ${trigger} — language, ${ok}`);
  return outcomeOf(trigger, stages, pending, stop);
}
