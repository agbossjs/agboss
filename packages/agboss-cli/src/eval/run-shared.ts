import {
  builtForEvalOf,
  evalSuiteOf,
  runNodeSuite,
  SpendMeter,
  suiteDirOf,
  type BuiltApplication,
  type ChaosOptions,
  type EvalReplay,
  type EvalRunOptions,
  type EvalWorkers,
  type FoundEvalSuite,
} from "@agboss/core/internal";
import type { Class } from "@agboss/core";
import type { EvalRunReport } from "@agboss/core/eval";
import { textOption, type CommandContext } from "../cli/context.js";
import { usageError, type CliError } from "../cli/errors.js";
import { nodeDigestOptionOf } from "./node-digest.js";
import { COMMAND, runOptionsOf, runsOf } from "./run-options.js";

/** What a run of a suite — alone or of `--all` — is given and made of (#864): its limits' meter, its workers, its application. */

/** The application as `eval run` builds it (storage in memory, one instance per attempt) — with the run's chaos, when it injects some. */
export function buildOf(
  context: CommandContext,
  application: Class,
  chaos: ChaosOptions | undefined,
): Promise<BuiltApplication> {
  return builtForEvalOf(application, {
    ...(chaos === undefined ? {} : { chaos }),
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
  });
}

/** What a run of one suite is given beyond how it runs: its limits' meter and its workers. */
export interface Shared {
  readonly meter: SpendMeter | undefined;
  readonly workers: EvalWorkers;
  /** `--replay-unchanged` (#863): the session that satisfies unchanged runs and judge verdicts from the cache. */
  readonly replay?: EvalReplay | undefined;
}

/** The options of `runSuiteOn`: how the suite runs, where its cassettes are, and the meter and the workers it shares. */
export const runningOf = (
  options: EvalRunOptions,
  shared: Shared,
  found: FoundEvalSuite,
): EvalRunOptions => ({
  // the limits are the shared meter's: it wins over the ones given beside it
  ...options,
  suiteDir: suiteDirOf(found.file),
  workers: shared.workers,
  ...(shared.meter === undefined ? {} : { meter: shared.meter }),
  ...(shared.replay === undefined ? {} : { replay: shared.replay }),
});

/** The meter the limits ask for; none without a limit. */
export const meterOf = (options: EvalRunOptions): SpendMeter | undefined =>
  options.maxSpendUsd === undefined && options.maxTokens === undefined
    ? undefined
    : new SpendMeter({
        ...(options.maxSpendUsd === undefined ? {} : { maxSpendUsd: options.maxSpendUsd }),
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      });

/** The usage error of an option that does not apply to a suite of one node. */
export function notForNode(found: FoundEvalSuite, option: string): CliError {
  return usageError(
    COMMAND,
    "usage.option-value",
    `option ${option} does not apply to ${found.name}: a suite of one node runs the node alone, on no application`,
  );
}

/** A suite of one node (#862) runs the node alone: no application is built, no profile or chaos applies to it. */
export async function nodeRanOf(
  context: CommandContext,
  application: Class,
  found: FoundEvalSuite,
  shared: Shared,
): Promise<EvalRunReport> {
  const { mode, runs, metamorphic, tier } = runOptionsOf(context, runsOf(context), undefined);
  return runNodeSuite(application, found.suite, {
    mode,
    tier,
    ...(runs === undefined ? {} : { runs }),
    ...(metamorphic === undefined ? {} : { metamorphic }),
    workers: shared.workers,
    ...(shared.meter === undefined ? {} : { meter: shared.meter }),
    ...(shared.replay === undefined ? {} : { replay: shared.replay }),
    suiteDir: suiteDirOf(found.file),
    ...nodeDigestOptionOf(context, found),
  });
}

export const isNodeSuite = (found: FoundEvalSuite): boolean =>
  evalSuiteOf(found.suite)?.target !== undefined;
