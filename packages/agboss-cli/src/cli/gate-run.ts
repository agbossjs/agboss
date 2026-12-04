import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { languageCheck, type LanguageCheck } from "./check-language.js";
import type { CommandContext, CommandOutcome } from "./context.js";
import { CliError, EXIT_CODES, type CliErrorKind } from "./errors.js";
import { buildStages } from "./gate-build.js";
import { gateCheck, gateFailure, printGateProblems } from "./gate-check.js";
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
  { stage: "supply-chain", isAsked: (_, trigger) => isProtected(trigger) },
  { stage: "eval", isAsked: (policy, trigger) => policy.gates?.[trigger]?.eval !== undefined },
  // an attestation needs the manifest of a build: with no `build:` in the policy there is none to sign
  {
    stage: "attest",
    isAsked: (policy, trigger) =>
      policy.gates?.[trigger]?.attest !== undefined && policy.build === undefined,
  },
];

/** A protected ref or a release: the triggers whose attestation and provenance are not optional. */
const isProtected = (trigger: Trigger): boolean => trigger === "protected" || trigger === "release";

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

/** Whether the policy asks for the tests stage at this trigger. */
export const asksTests = (policy: GatesPolicy, trigger: Trigger): boolean =>
  policy.tests !== undefined || policy.gates?.[trigger]?.tests !== undefined;

/** The project's root: the folder of the nearest `package.json` from the working directory. */
function rootFrom(cwd: string): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return resolve(cwd);
  }
}

/**
 * The tests stage (#997, #1464 decision 26): `tests.command` of the policy, run in the project's
 * root with its output on stderr. It fails closed: a policy that asks for tests and names no command
 * has nothing to run (`gate.tests-command-missing`), and a command that exits non-zero is
 * `tests.command-failed`; both are exit 7. The command is the project's own (`npm test`), never a
 * report committed to the repository.
 */
function testsStop(context: CommandContext, policy: GatesPolicy): Stop | undefined {
  const command = policy.tests?.command;
  if (command === undefined)
    return {
      failure: new CliError(
        "gate",
        "gate.tests-command-missing",
        "gates.yaml requires tests and names no tests.command to run them",
      ),
      failedStage: "tests",
    };
  context.say(`running the tests: ${command}`);
  const ran = spawnSync(command, {
    shell: true,
    cwd: rootFrom(context.io.cwd),
    stdio: ["ignore", 2, 2],
  });
  if (ran.status === 0) return undefined;
  return {
    failure: new CliError(
      "gate",
      "tests.command-failed",
      `tests.command exited ${String(ran.status)}`,
    ),
    failedStage: "tests",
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
  const testsFailure = asksTests(policy, trigger) ? testsStop(context, policy) : undefined;
  if (testsFailure !== undefined)
    return outcomeOf(trigger, [...gated.stages, failed("tests", "gate")], pending, testsFailure);
  const tested = asksTests(policy, trigger) ? [passed("tests")] : [];
  const built = await buildStages(context, trigger, policy);
  const stages = [...gated.stages, ...tested, ...built.stages];
  context.say(
    `ok: gate run ${trigger} — ${[...before.map((one) => one.stage), gated.ok, ...tested.map((one) => one.stage), ...built.stages.map((one) => one.stage)].join(", ")}${built.said === undefined ? "" : ` (${built.said})`}`,
  );
  return outcomeOf(trigger, stages, pending, built.stop);
}
