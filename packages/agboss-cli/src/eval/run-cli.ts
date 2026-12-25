import {
  EvalWorkers,
  loadEvalSuites,
  runSuiteOn,
  type ChaosOptions,
  type FoundEvalSuite,
} from "@agboss/core/internal";
import { loadCliApplication, type CliApplication } from "../cli/cli-application.js";
import {
  flagOption,
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { baselineOf } from "./baseline.js";
import { chaosOf } from "./chaos-options.js";
import { affectedOptionOf } from "./affected-cli.js";
import { checkAllOptions, runAllOf } from "./run-all.js";
import { concurrencyOf, runOptionsOf, runsOf, suiteOf, tierOf } from "./run-options.js";
import { finishedOf } from "./run-settle.js";
import { gateWarningsOf, isGateSkipped, triggerOf } from "./judge-gate-cli.js";
import { checkJudgesUnchanged } from "./judge-changed.js";
import { attestedOfRun, runReplayTtlOf, replaySessionOf } from "./replay-cli.js";
import { rootOf } from "./surfaces-cli.js";
import {
  buildOf,
  isNodeSuite,
  meterOf,
  nodeRanOf,
  notForNode,
  runningOf,
  type Shared,
} from "./run-shared.js";

export { suiteOf } from "./run-options.js";

/**
 * `agboss eval run [--suite <name>] [--runs <k>] [--mode <fast-gate|stability>] [--report <run.json>] [--html <file>]
 * [--baseline <file.json> | --no-baseline] [--baseline-dir <dir>] [--save-baseline [<file.json>]] [--max-spend <usd>]
 * [--max-tokens <n>] [--chaos <rate> --chaos-seed <n> [--chaos-failures <list>]] [--metamorphic | --no-metamorphic]
 * [--profile <list>]` (#396 PR 2, PR 3, PR 6, #864): the application built as `createApp` builds it, the suite run
 * on it — every case up to `--runs` times (the fast gate stops a case at its first failure, `--mode stability` runs
 * them all) — its table printed, each case against the suite's baseline when there is one (exit 5 when a case
 * regressed), the artifact written with `--report`, then its HTML report with `--html` (#397 PR 1). `--max-spend`
 * and `--max-tokens` end the run when reached (exit 8, `eval.budget-exceeded`): the runs left are skipped and
 * nothing is saved as a baseline.
 */

/** `eval run --suite <name>` (or the application's one suite). */
async function runOneOf(
  context: CommandContext,
  loaded: CliApplication,
  found: FoundEvalSuite,
  chaos: ChaosOptions | undefined,
): Promise<CommandOutcome> {
  const options = runOptionsOf(context, runsOf(context), chaos);
  // before the replay session, the Judge Gate and any model: a changed judge ends the run at $0 (decision 144.3)
  await checkJudgesUnchanged(context, loaded, [found], tierOf(context));
  const root = rootOf(context, loaded.path.file);
  const trigger = triggerOf(context);
  const attested = attestedOfRun(context, root, trigger);
  const ttlMs = runReplayTtlOf(context, root, trigger, attested);
  const shared: Shared = {
    meter: meterOf(options),
    workers: new EvalWorkers(concurrencyOf(context, chaos)),
    replay:
      ttlMs > 0
        ? await replaySessionOf(context, loaded, [found], { ttlMs, chaos, attested })
        : undefined,
  };
  if (isNodeSuite(found)) {
    for (const [given, option] of [
      [chaos !== undefined, "--chaos"],
      [textOption(context.values, "profile") !== undefined, "--profile"],
    ] as const)
      if (given) throw notForNode(found, option);
    return finishedOf(
      context,
      found,
      await nodeRanOf(context, loaded.application, found, shared),
      [],
    );
  }
  baselineOf(context, found.name, tierOf(context));
  const built = await buildOf(context, loaded.application, chaos);
  try {
    // the judges verify before they score (#871); a judge that is not reliable blocks the run, exit 8
    const gate = await gateWarningsOf(context, built, found, loaded.application);
    const ran = await runSuiteOn(built, found.suite, runningOf(options, shared, found));
    return await finishedOf(context, found, ran, [...built.app.warnings, ...gate]);
  } finally {
    await built.app.close();
  }
}

export async function evalRunCommand(context: CommandContext): Promise<CommandOutcome> {
  const chaos = chaosOf(context);
  // --affected selects among every suite: it implies --all
  const isAll = flagOption(context.values, "all") || affectedOptionOf(context) !== undefined;
  // every option is read before anything is loaded or built: a usage error costs nothing
  runOptionsOf(context, runsOf(context), chaos);
  concurrencyOf(context, chaos);
  isGateSkipped(context);
  if (isAll) checkAllOptions(context);
  const loaded = await loadCliApplication(context);
  if (isAll) return runAllOf(context, loaded, chaos);
  const found = suiteOf(context, await loadEvalSuites(loaded.application, loadOptions(context)));
  return runOneOf(context, loaded, found, chaos);
}
