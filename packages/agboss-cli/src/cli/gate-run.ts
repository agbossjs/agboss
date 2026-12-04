import type { DeferredItem } from "./check-approvals-source.js";
import { languageCheck } from "./check-language.js";
import type { CommandContext, CommandOutcome } from "./context.js";
import { CliError, EXIT_CODES, type CliErrorKind } from "./errors.js";
import type { PackageProvenance } from "@agboss/core/internal";
import { buildStages } from "./gate-build.js";
import { gateCheckAsData } from "./gate-check-data.js";
import { gateCheck, gateFailure, printGateProblems } from "./gate-check.js";
import { asksTests, testsStop } from "./gate-tests-stage.js";
import { supplyChainStage } from "./gate-supply-chain.js";
import { compatibilityStop, languageStop, type Stop } from "./gate-stop.js";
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
  readonly deferredItems?: readonly DeferredItem[];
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
      deferredItems: checked.deferredItems,
    };
  printGateProblems(context, checked.problems);
  const stage = checked.failedStage ?? "gate";
  return {
    stages: [...before, failed(stage, "gate")],
    stop: { failure: gateFailure(checked.problems.length, stage), failedStage: stage },
    deferred: checked.deferred,
    deferredItems: checked.deferredItems,
  };
}

/** The language and the compatibility stages: where they stop, or the stages that passed. */
async function loadedStages(
  context: CommandContext,
  policy: GatesPolicy,
  lead: readonly StageReport[],
): Promise<
  | { readonly stop: Stop; readonly stages: readonly StageReport[] }
  | { readonly before: readonly StageReport[] }
> {
  const language = await languageCheck(context);
  const stopped = languageStop(context, language, policy);
  if (stopped !== undefined)
    return { stop: stopped, stages: [...lead, failed("language", stopped.failure.kind)] };
  const compatibility = compatibilityStop(context, language, policy);
  if (compatibility.stop !== undefined)
    return {
      stop: compatibility.stop,
      stages: [
        ...lead,
        passed("language"),
        failed("compatibility", compatibility.stop.failure.kind),
      ],
    };
  return {
    before: [...lead, passed("language"), ...(compatibility.ran ? [passed("compatibility")] : [])],
  };
}

/**
 * The first stage of a protected ref or a release (#1485, decision 132): `supply-chain`. Where `gates.yaml` names a
 * signed exception, the trust checks that read the tree as data run first (the policy's signature, the registry,
 * the approvals — no code loaded): an unsigned edit of the policy must not excuse a package.
 */
async function supplyFirst(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  pending: readonly string[],
): Promise<
  | { readonly outcome: CommandOutcome }
  | { readonly lead: readonly StageReport[]; readonly provenance: PackageProvenance | undefined }
> {
  if (!isProtected(trigger)) return { lead: [], provenance: undefined };
  if ((policy.supplyChain?.allowUnverifiedPackages?.length ?? 0) > 0) {
    const trusted = await gateStop(context, trigger, policy, [], gateCheckAsData);
    if (trusted.stop !== undefined)
      return { outcome: outcomeOf(trigger, trusted.stages, pending, trusted.stop) };
  }
  const supplied = await supplyChainStage(context, policy);
  if (supplied.stop !== undefined)
    return { outcome: outcomeOf(trigger, [supplied.report], pending, supplied.stop) };
  return { lead: [supplied.report], provenance: supplied.provenance };
}

/**
 * Runs the trigger's stages of the policy in order, stopping at the first that fails. On a protected ref or a
 * release `supply-chain` (#1485) is the first: it reads the lockfile and asks the network and loads nothing of the
 * project, while every stage after it loads the application — so a compromised `@agboss/*` package is never
 * loaded, let alone run with the project's secrets.
 */
export async function gateRun(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
): Promise<CommandOutcome> {
  const pending = pendingStagesOf(policy, trigger);
  const first = await supplyFirst(context, trigger, policy, pending);
  if ("outcome" in first) return first.outcome;
  const { lead, provenance } = first;
  const loaded = await loadedStages(context, policy, lead);
  if ("stop" in loaded) return outcomeOf(trigger, loaded.stages, pending, loaded.stop);
  const { before } = loaded;
  const gated = await gateStop(context, trigger, policy, before);
  if (gated.stop !== undefined || gated.ok === undefined)
    return outcomeOf(trigger, gated.stages, pending, gated.stop);
  return afterGate(context, trigger, policy, {
    before,
    gated: gated.stages,
    ok: gated.ok,
    pending,
    provenance,
  });
}

/** What the stages after the gate need of the ones before. */
interface AfterGate {
  readonly before: readonly StageReport[];
  readonly gated: readonly StageReport[];
  readonly ok: string;
  readonly pending: readonly string[];
  readonly provenance: PackageProvenance | undefined;
}

/** The stages after the gate passed: `tests`, then `build` and `attest`. */
async function afterGate(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  { before, gated, ok, pending, provenance }: AfterGate,
): Promise<CommandOutcome> {
  const testsFailure = asksTests(policy, trigger) ? testsStop(context, policy) : undefined;
  if (testsFailure !== undefined)
    return outcomeOf(trigger, [...gated, failed("tests", "gate")], pending, testsFailure);
  const tested = asksTests(policy, trigger) ? [passed("tests")] : [];
  const built = await buildStages(context, trigger, policy, provenance);
  const stages = [...gated, ...tested, ...built.stages];
  const after = [...tested, ...built.stages].map((one) => one.stage);
  context.say(
    `ok: gate run ${trigger} — ${[...before.map((one) => one.stage), ok, ...after].join(", ")}${built.said === undefined ? "" : ` (${built.said})`}`,
  );
  return outcomeOf(trigger, stages, pending, built.stop);
}
