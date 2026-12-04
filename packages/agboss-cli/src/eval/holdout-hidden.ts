import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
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
import { applicationPathOf } from "../cli/application-path.js";
import { loadCliApplication } from "../cli/cli-application.js";
import { loadOptions, textOption, type CommandContext, type OptionValues } from "../cli/context.js";
import { isCutShort } from "./baseline-save.js";
import { passRateOf, type HiddenRunner } from "./holdout-seam.js";
import { runOptionsOf } from "./run-options.js";
import { buildOf, isNodeSuite, meterOf, nodeRanOf, runningOf, type Shared } from "./run-shared.js";
import { rootOf } from "./surfaces-cli.js";

/**
 * The hidden run of the eval stage (#1468, AC2): the suite's judges on the hidden cases, and only a count comes out. The
 * guarantee is made here, not by convention. The run is built from a whitelist of options (no `--report`, `--html`,
 * `--baseline`, `--save-baseline`, `--judge-gate-*`, no cache), on an application of in-memory stores; the output of the
 * command and the process's own stdout and stderr are closed for its duration (a log of the application never carries a
 * case); the report is read for its pass rate and dropped; and the files a run could leave under `.agboss` are listed
 * before and after — a change fails the run closed, as `eval.holdout-unavailable` (exit 8), whatever the cause.
 */

/** The options the hidden run takes from the stage: where the project is, how it runs and what is left of the limits. */
const TAKEN = ["application", "project", "profile", "mode", "max-spend", "max-tokens"] as const;

/** The options of the run, and nothing else. */
export function hiddenValuesOf(values: OptionValues): OptionValues {
  return Object.fromEntries(
    TAKEN.flatMap((name) => {
      const given = textOption(values, name);
      return given === undefined ? [] : [[name, given]];
    }),
  );
}

const sink = { write: (): boolean => true };

/** The command's context with its outputs closed and only the whitelisted options. */
export function quietContextOf(context: CommandContext): CommandContext {
  return {
    ...context,
    command: "eval run",
    positionals: [],
    values: hiddenValuesOf(context.values),
    io: { ...context.io, stdout: sink, stderr: sink },
    say: () => undefined,
    warn: () => undefined,
  };
}

/** Every path under `dir` with its size and time, sorted: what a run left there shows as a difference. */
export function listingOf(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => {
      const stat = lstatSync(join(dir, name));
      return `${name}:${String(stat.size)}:${String(stat.mtimeMs)}`;
    })
    .sort();
}

/** Runs `work` with the process's stdout and stderr closed. */
export async function silently<T>(work: () => Promise<T>): Promise<T> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = () => true;
  process.stderr.write = () => true;
  try {
    return await work();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

/** The suite as it runs on the hidden cases: the project's own suite is left as it is. */
async function hiddenFoundOf(
  context: CommandContext,
  suite: string,
  cases: readonly HoldoutCase[],
): Promise<{
  readonly found: FoundEvalSuite;
  readonly application: Parameters<typeof buildOf>[1];
}> {
  const loaded = await loadCliApplication(context);
  const own = (await loadEvalSuites(loaded.application, loadOptions(context))).find(
    (one) => one.name === suite,
  );
  const hidden =
    own === undefined
      ? undefined
      : hiddenSuiteOf(own.suite, cases.map((one) => one.record) as readonly EvalCase[]);
  if (own === undefined || hidden === undefined)
    throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
  return { found: { ...own, suite: hidden }, application: loaded.application };
}

/** The pass rate of the hidden cases; a run a limit cut short counts nothing. */
async function passRateOfHidden(
  context: CommandContext,
  suite: string,
  cases: readonly HoldoutCase[],
): Promise<PassRate> {
  const { found, application } = await hiddenFoundOf(context, suite, cases);
  const options = runOptionsOf(context, undefined, undefined);
  const shared: Shared = { meter: meterOf(options), workers: new EvalWorkers(1) };
  if (isNodeSuite(found)) {
    const report = await nodeRanOf(context, application, found, shared);
    if (isCutShort(report)) throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
    return passRateOf(report.summary);
  }
  const built = await buildOf(context, application, undefined);
  try {
    const report = await runSuiteOn(built, found.suite, runningOf(options, shared));
    if (isCutShort(report)) throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
    return passRateOf(report.summary);
  } finally {
    await built.app.close();
  }
}

/** Where a run could leave a file: the project's and the working directory's `.agboss`. */
const placesOf = (context: CommandContext): readonly string[] => [
  join(rootOf(context, applicationPathOf(context).file), ".agboss"),
  join(context.io.cwd, ".agboss"),
];

/** Runs `work` with the outputs closed; a file it left in any of `places` fails the run, whatever the file holds. */
export async function withoutTrace<T>(
  places: readonly string[],
  work: () => Promise<T>,
): Promise<T> {
  const before = places.map(listingOf);
  const result = await silently(work);
  // a trace, a cache or a log left behind is a case in the repository's tree
  if (JSON.stringify(before) !== JSON.stringify(places.map(listingOf)))
    throw new Error("a hidden run left a file");
  return result;
}

/**
 * The hidden runner the gate's holdout seam is given: a count of passes, and no trace of the cases anywhere. Any failure of the
 * run — a case the suite refuses, a model, a file left behind — is the one refusal with no text of it: the message of an error
 * could carry a case.
 */
export const hiddenRunner: HiddenRunner = async (context, suite, cases) => {
  const quiet = quietContextOf(context);
  try {
    return await withoutTrace(placesOf(quiet), () => passRateOfHidden(quiet, suite, cases));
  } catch {
    throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
  }
};
