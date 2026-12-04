import {
  canRunHoldout,
  createFilesystemHoldoutStore,
  HOLDOUT_NAMESPACE,
  HoldoutRefusal,
  HoldoutUnavailableError,
  holdoutGapMessage,
  publicKeyOfLine,
  runHoldout,
  maxGapOf,
  SignerRole,
  type HoldoutCase,
  type HoldoutReport,
  type HoldoutRun,
  type HoldoutSigner,
  type PassRate,
} from "@agboss/core/internal";
import { textOption, trustedEnvOf, type CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import type { GatesPolicy, Trigger } from "../cli/gates-policy.js";
import { pinOfEnv, storeDirOf, unavailableOf } from "./holdout-access.js";
import { publicKeyTextOf, signWithSshKeygen } from "./ssh-sign.js";
import { readTrust } from "./trust-store.js";

/**
 * The holdout step of the `eval` stage of `gate run` (#1468, decision 127) — the one function the stage calls once
 * `asksHoldoutRun` says the gate asks for it (`holdout: true` on `release` or `schedule`). It runs it
 * for every suite it is given, fail-fast: a refusal is `eval.holdout-unavailable` (exit 8) and a gap over
 * `holdoutMaxGap` is `eval.holdout-gap` (exit 5), each stopping the stage with the reports so far. The predicate that keeps a
 * laptop and a pull request out is evaluated by `runHoldout` before the store is touched.
 */

/** One suite the stage runs the holdout of: what the stage knows of its visible run and how to run the hidden cases. */
export interface HoldoutSuiteRun {
  readonly suite: string;
  readonly holdoutReference: string;
  readonly holdoutBudget?: number;
  readonly holdoutMaxGap?: number;
  /** The suite's visible pass rate in this stage. */
  readonly visible: PassRate;
  /** The hash of the judges that score the hidden cases. */
  readonly holdoutJudgeHash: string;
  /** Runs the hidden cases and returns only how many passed. */
  readonly evaluate: (cases: readonly HoldoutCase[]) => Promise<PassRate>;
}

/** What the holdout step came to. */
export interface HoldoutStageOutcome {
  readonly reports: readonly HoldoutReport[];
  /** The failure that stops the stage; none when every suite passed or the holdout was not asked for. */
  readonly failure?: CliError;
}

/** The gap breach as the CLI's error: the gap, the threshold and nothing of the cases. */
export const gapFailureOf = (report: HoldoutReport): CliError =>
  new CliError("quality", "eval.holdout-gap", holdoutGapMessage(report), {
    details: { suite: report.suite, gap: report.gap, holdoutMaxGap: report.holdoutMaxGap },
  });

/** CI's own attester key: `--attest-key`, else `AGBOSS_ATTESTER_KEY_PATH`, an active attester of the registry. */
function attesterOf(context: CommandContext, root: string): HoldoutSigner {
  const env = trustedEnvOf(context.io);
  const path = textOption(context.values, "attest-key") ?? env.AGBOSS_ATTESTER_KEY_PATH;
  if (path === undefined || path === "")
    throw new HoldoutUnavailableError({ reason: HoldoutRefusal.NoAttester });
  const fingerprint = publicKeyOfLine(publicKeyTextOf(path))?.fingerprint;
  const held = [...(readTrust(context, root).registry?.signers.values() ?? [])].find(
    (one) => one.key.fingerprint === fingerprint,
  );
  if (fingerprint === undefined || held?.role !== SignerRole.Attester)
    throw new HoldoutUnavailableError({ reason: HoldoutRefusal.NoAttester });
  return { fingerprint, sign: (text) => signWithSshKeygen(path, HOLDOUT_NAMESPACE, text, env) };
}

/** Whether the policy asks this trigger's gate to run the hidden cases (`holdout: true`, valid only on `release` and `schedule`). */
export const asksHoldoutRun = (policy: GatesPolicy, trigger: Trigger): boolean =>
  // the parser refuses `holdout: true` on the other gates; a policy built by hand does not ask for it there either
  (trigger === "release" || trigger === "schedule") &&
  policy.gates?.[trigger]?.eval?.holdout === true;

/** What the stage gives the run of every suite. */
interface StageInput {
  readonly root: string;
  readonly trigger: Trigger;
  readonly policy: GatesPolicy;
  readonly suites: readonly HoldoutSuiteRun[];
}

/** The monthly budget the suite and the project's policy give: the suite's own first. */
const budgetOfPolicy = (suite: HoldoutSuiteRun, policy: GatesPolicy): HoldoutRun["budget"] => ({
  ...(suite.holdoutBudget === undefined ? {} : { suite: suite.holdoutBudget }),
  ...(policy.eval?.holdoutBudget === undefined ? {} : { project: policy.eval.holdoutBudget }),
});

/** The run of one suite: the trusted environment, the registry and the level, the store, the pin and CI's attester. */
function runOf(context: CommandContext, input: StageInput, suite: HoldoutSuiteRun): HoldoutRun {
  const env = trustedEnvOf(context.io);
  const { registry, mode } = readTrust(context, input.root);
  if (registry === undefined)
    throw new HoldoutUnavailableError({ reason: HoldoutRefusal.StateInvalid });
  const dir = storeDirOf(context);
  return {
    trigger: input.trigger,
    env,
    suite: suite.suite,
    holdoutReference: suite.holdoutReference,
    store: dir === undefined ? undefined : createFilesystemHoldoutStore(dir),
    registry,
    mode,
    ...pinOfEnv(env),
    budget: budgetOfPolicy(suite, input.policy),
    holdoutMaxGap: maxGapOf(suite.holdoutMaxGap, input.policy.eval?.holdoutMaxGap),
    visible: suite.visible,
    holdoutJudgeHash: suite.holdoutJudgeHash,
    attester: attesterOf(context, input.root),
    evaluate: suite.evaluate,
    now: () => new Date(),
  };
}

/** Runs the holdout of each suite given, with the budget and the threshold of the policy; the caller has asked `asksHoldoutRun`. */
export async function holdoutStage(
  context: CommandContext,
  input: StageInput,
): Promise<HoldoutStageOutcome> {
  const reports: HoldoutReport[] = [];
  try {
    // before the registry, the key or the store: a laptop, a pull request or an unprotected ref reads nothing
    if (!canRunHoldout(input.trigger, trustedEnvOf(context.io)))
      throw new HoldoutUnavailableError({ reason: HoldoutRefusal.NotProtected });
    for (const suite of input.suites) {
      const report = await runHoldout(runOf(context, input, suite));
      reports.push(report);
      if (report.verdict === "fail") return { reports, failure: gapFailureOf(report) };
    }
    return { reports };
  } catch (error) {
    if (error instanceof HoldoutUnavailableError) return { reports, failure: unavailableOf(error) };
    throw error;
  }
}
