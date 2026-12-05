import { dirname, resolve } from "node:path";
import {
  evalSuiteOf,
  hiddenSuiteOf,
  HoldoutRefusal,
  HoldoutUnavailableError,
  loadEvalSuites,
  runSuiteOn,
  EvalWorkers,
  type FoundEvalSuite,
  type HoldoutCase,
  type PassRate,
} from "@agboss/core/internal";
import type { EvalCase } from "@agboss/core/eval";

import { loadCliApplication } from "../cli/cli-application.js";
import { loadOptions, type CommandContext } from "../cli/context.js";
import { isCutShort } from "./baseline-save.js";
import { passRateOf } from "./holdout-seam.js";
import { runOptionsOf } from "./run-options.js";
import { buildOf, isNodeSuite, meterOf, nodeRanOf, runningOf, type Shared } from "./run-shared.js";

/** Whether a hidden record is the pure data of a case: an object with a text `name` (the set was made of such records, and the run re-checks it). */
const isEvalCase = (record: unknown): record is EvalCase =>
  typeof record === "object" && record !== null && typeof Reflect.get(record, "name") === "string";

/** The hidden records as cases; a record that is none refuses the run (`eval.holdout-unavailable`, `run-failed`), never runs short. */
export function evalCasesOf(cases: readonly HoldoutCase[]): readonly EvalCase[] {
  return cases.map((one) => {
    if (!isEvalCase(one.record))
      throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
    return one.record;
  });
}

/**
 * The hidden evaluation itself (#1468, AC2), run only inside the child process of `holdout-child.ts`: the application and the
 * suite are loaded there and nowhere else, the suite is cloned onto the hidden cases (`hiddenSuiteOf`: an allow-list of options,
 * no cassette), the run is in memory, and what comes out is a pass rate — the report is read for it and dropped.
 */

/** The suite as it runs on the hidden cases, loaded and checked before anything is listed or run. */
export interface Prepared {
  readonly found: FoundEvalSuite;
  readonly application: Parameters<typeof buildOf>[1];
  /** Where the suite's own cassettes are, besides the project: a recording there would be a case on disk. */
  readonly cassettes: readonly string[];
}

/** The suite as it runs on the hidden cases: the project's own suite is left as it is. */
export async function preparedOf(
  context: CommandContext,
  suite: string,
  cases: readonly HoldoutCase[],
): Promise<Prepared> {
  const loaded = await loadCliApplication(context, { projectEnv: false });
  const own = (await loadEvalSuites(loaded.application, loadOptions(context))).find(
    (one) => one.name === suite,
  );
  if (own === undefined) throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
  const meta = evalSuiteOf(own.suite);
  if (meta === undefined) throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
  const hidden = hiddenSuiteOf(own.suite, evalCasesOf(cases));
  const folder = dirname(own.file);
  const cassettes = [
    resolve(folder, meta.modelCassette?.dir ?? "__snapshots__"),
    ...(meta.toolCassette === undefined ? [] : [dirname(resolve(folder, meta.toolCassette))]),
  ];
  return { found: { ...own, suite: hidden }, application: loaded.application, cassettes };
}

/** The pass rate of the hidden cases; a run a limit cut short counts nothing. */
export async function passRateOfHidden(
  context: CommandContext,
  prepared: Prepared,
): Promise<PassRate> {
  const { found, application } = prepared;
  const options = runOptionsOf(context, undefined, undefined);
  const shared: Shared = { meter: meterOf(options), workers: new EvalWorkers(1) };
  if (isNodeSuite(found)) {
    const report = await nodeRanOf(context, application, found, shared);
    if (isCutShort(report)) throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
    return passRateOf(report.summary);
  }
  const built = await buildOf(context, application, undefined);
  try {
    const report = await runSuiteOn(built, found.suite, runningOf(options, shared));
    if (isCutShort(report)) throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
    return passRateOf(report.summary);
  } finally {
    await built.app.close();
  }
}
