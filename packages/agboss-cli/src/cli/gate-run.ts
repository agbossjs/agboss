import { languageCheck, type LanguageCheck } from "./check-language.js";
import type { CommandContext, CommandOutcome } from "./context.js";
import { CliError, EXIT_CODES, type CliErrorKind } from "./errors.js";
import { buildStages } from "./gate-build.js";
import { gateCheck, gateFailure, printGateProblems } from "./gate-check.js";
import { asksTests, testsStop } from "./gate-tests-stage.js";
import { supplyChainStage } from "./gate-supply-chain.js";
import { compatibilityStop, promotedText, type Stop } from "./gate-stop.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/**
 * `agboss gate run <trigger>` (#1464, decision 26): the one CI entry point. It runs the stages the
 * trigger declares, fail-fast, in one process, in a fixed order — `check` (language) → compatibility
 * (`compatibility.against` of the policy, `check --against`'s own function) → `gate check` → `tests`
 * (`tests.command` of the policy, #997) → `build` and `attest` (#1461: the manifest of the profiles the trigger attests,
 * signed with CI's own attester key); supply-chain and eval are stages later waves add —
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
  { stage: "eval", isAsked: (policy, trigger) => policy.gates?.[trigger]?.eval !== undefined },
  // an attestation needs the manifest of a build: with no `build:` in the policy there is none to sign
  {
    stage: "attest",
    isAsked: (policy, trigger) =>
      policy.gates?.[trigger]?.attest !== undefined && policy.build === undefined,
  },
];

/** A protected ref or a release: the triggers whose attestation and provenance are not optional. */
export const isProtected = (trigger: Trigger): boolean =>
  trigger === "protected" || trigger === "release";

/**
 * The stages the policy and the trigger ask for that this version of the CLI does not run yet: each
 * lands with its wave (#864 eval, #1485 supply-chain) and is named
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
          }),
    },
    warnings: pending.map((stage) => `[gate.stage-pending] ${stage} is not run by this version`),
    ...(stop === undefined ? {} : { failure: stop.failure }),
  };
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

/** The gate stage: what the repository and the process say, after the earlier stages passed. */
export async function gateStop(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  before: readonly StageReport[],
  check: typeof gateCheck = gateCheck,
): Promise<{
  readonly stages: readonly StageReport[];
  readonly stop?: Stop;
  readonly ok?: string;
  readonly deferred?: readonly string[];
}> {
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
      },
    };
  if (checked.problems.length === 0)
    return {
      stages: [...before, passed("gate")],
      ok: checked.checks.join(", "),
      deferred: checked.deferred,
    };
  printGateProblems(context, checked.problems);
  const stage = checked.failedStage ?? "gate";
  return {
    stages: [...before, failed(stage, "gate")],
    stop: { failure: gateFailure(checked.problems.length, stage), failedStage: stage },
    deferred: checked.deferred,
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
  const compatibility = compatibilityStop(context, language, policy);
  if (compatibility.stop !== undefined)
    return outcomeOf(
      trigger,
      [passed("language"), failed("compatibility", compatibility.stop.failure.kind)],
      pending,
      compatibility.stop,
    );
  const before = [passed("language"), ...(compatibility.ran ? [passed("compatibility")] : [])];
  const gated = await gateStop(context, trigger, policy, before);
  if (gated.stop !== undefined || gated.ok === undefined)
    return outcomeOf(trigger, gated.stages, pending, gated.stop);
  return afterGate(context, trigger, policy, {
    before,
    gated: gated.stages,
    ok: gated.ok,
    pending,
  });
}

/** What the stages after the gate need of the ones before. */
interface AfterGate {
  readonly before: readonly StageReport[];
  readonly gated: readonly StageReport[];
  readonly ok: string;
  readonly pending: readonly string[];
}

/**
 * The stages after the gate passed: `supply-chain` (protected and release, #1485: before a test, an eval or a
 * build runs, so a compromised package never runs with the project's secrets), `tests`, then `build` and `attest`.
 */
async function afterGate(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  { before, gated, ok, pending }: AfterGate,
): Promise<CommandOutcome> {
  const supplied = isProtected(trigger) ? await supplyChainStage(context, policy) : undefined;
  const supply = supplied === undefined ? [] : [supplied.report];
  if (supplied?.stop !== undefined)
    return outcomeOf(trigger, [...gated, ...supply], pending, supplied.stop);
  const testsFailure = asksTests(policy, trigger) ? testsStop(context, policy) : undefined;
  if (testsFailure !== undefined)
    return outcomeOf(
      trigger,
      [...gated, ...supply, failed("tests", "gate")],
      pending,
      testsFailure,
    );
  const tested = asksTests(policy, trigger) ? [passed("tests")] : [];
  const built = await buildStages(context, trigger, policy, supplied?.provenance);
  const stages = [...gated, ...supply, ...tested, ...built.stages];
  const after = [...supply, ...tested, ...built.stages].map((one) => one.stage);
  context.say(
    `ok: gate run ${trigger} — ${[...before.map((one) => one.stage), ok, ...after].join(", ")}${built.said === undefined ? "" : ` (${built.said})`}`,
  );
  return outcomeOf(trigger, stages, pending, built.stop);
}
