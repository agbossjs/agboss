import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
import { applicationPathOf } from "../cli/application-path.js";
import { loadCliApplication } from "../cli/cli-application.js";
import { loadOptions, textOption, type CommandContext, type OptionValues } from "../cli/context.js";
import { hiddenEnvOf, inHiddenEnv } from "./holdout-hidden-env.js";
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

/** Folders no listing reads: installed packages and git's object store, which no run of a suite writes a case into. */
const SKIPPED = new Set(["node_modules", ".git"]);

/** Every path under `dir` with its size and time: what a run left there shows as a difference. */
export function listingOf(dir: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  if (!existsSync(dir)) return found;
  const walk = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (SKIPPED.has(entry.name)) continue;
      const path = join(folder, entry.name);
      const stat = lstatSync(path);
      // a folder's own time moves with every file in it: only its children say what changed, and a folder that was there stays
      found.set(
        join(prefix, entry.name),
        entry.isDirectory() ? "folder" : `${String(stat.size)}:${String(stat.mtimeMs)}`,
      );
      if (entry.isDirectory()) walk(path, join(prefix, entry.name));
    }
  };
  walk(dir, "");
  return found;
}

/** The paths of `after` that are not in `before` or are not what they were. */
export function changedPathsOf(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): readonly string[] {
  return [...after].filter(([path, state]) => before.get(path) !== state).map(([path]) => path);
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

/** The suite as it runs on the hidden cases, loaded and checked before anything is listed or run. */
interface Prepared {
  readonly found: FoundEvalSuite;
  readonly application: Parameters<typeof buildOf>[1];
  /** Where the suite's own cassettes are, besides the project: a recording there would be a case on disk. */
  readonly cassettes: readonly string[];
}

/** The suite as it runs on the hidden cases: the project's own suite is left as it is. */
async function preparedOf(
  context: CommandContext,
  suite: string,
  cases: readonly HoldoutCase[],
): Promise<Prepared> {
  const loaded = await loadCliApplication(context);
  const own = (await loadEvalSuites(loaded.application, loadOptions(context))).find(
    (one) => one.name === suite,
  );
  const hidden =
    own === undefined
      ? undefined
      : hiddenSuiteOf(own.suite, cases.map((one) => one.record) as unknown as readonly EvalCase[]);
  if (own === undefined || hidden === undefined)
    throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
  const meta = evalSuiteOf(own.suite);
  const folder = dirname(own.file);
  const cassettes = [
    resolve(folder, meta?.modelCassette?.dir ?? "__snapshots__"),
    ...(meta?.toolCassette === undefined ? [] : [dirname(resolve(folder, meta.toolCassette))]),
  ];
  return { found: { ...own, suite: hidden }, application: loaded.application, cassettes };
}

/** The pass rate of the hidden cases; a run a limit cut short counts nothing. */
async function passRateOfHidden(context: CommandContext, prepared: Prepared): Promise<PassRate> {
  const { found, application } = prepared;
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

/**
 * Where a run could leave a file: the whole project (its root, less `node_modules` and `.git`), the working directory, and the
 * suite's own cassette folders — a trace, a cassette, a cache or a log of a case is a case in the repository's tree.
 */
const placesOf = (context: CommandContext, cassettes: readonly string[]): readonly string[] => [
  ...new Set([
    rootOf(context, applicationPathOf(context).file),
    resolve(context.io.cwd),
    ...cassettes,
  ]),
];

/** Takes away from `places` whatever is new or changed there since `before`. */
function removeLeft(
  places: readonly string[],
  before: readonly ReadonlyMap<string, string>[],
): boolean {
  let isLeft = false;
  for (const [index, place] of places.entries()) {
    for (const path of changedPathsOf(before[index] ?? new Map(), listingOf(place))) {
      isLeft = true;
      rmSync(join(place, path), { recursive: true, force: true });
    }
  }
  return isLeft;
}

/**
 * Runs `work` with the outputs closed, the exporters off, and a private folder (mode 0700, removed whatever happens) as its
 * temporary folder. What it leaves in any of `places` — new or changed, whether `work` returned or threw — is removed and the
 * run is refused (`eval.holdout-unavailable`, `run-failed`): the repository's tree is the second line of defence.
 */
export async function withoutTrace<T>(
  places: readonly string[],
  work: (scratch: string) => Promise<T>,
): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), "agboss-hidden-"));
  chmodSync(scratch, 0o700);
  const before = places.map(listingOf);
  let result: T | undefined;
  let failed = false;
  try {
    result = await silently(() => inHiddenEnv(scratch, () => work(scratch)));
  } catch {
    failed = true;
  } finally {
    const isLeft = removeLeft(places, before);
    rmSync(scratch, { recursive: true, force: true });
    if (isLeft) failed = true;
  }
  if (failed || result === undefined) throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
  return result;
}

/**
 * The hidden runner the gate's holdout seam is given: a count of passes, and no trace of the cases anywhere. Any failure of the
 * run — a case or a cassette mode the suite refuses, a model, a file left behind — is the one refusal with no text of it: the
 * message of an error could carry a case.
 */
export const hiddenRunner: HiddenRunner = async (context, suite, cases) => {
  const quiet = quietContextOf(context);
  try {
    const prepared = await preparedOf(quiet, suite, cases);
    return await withoutTrace(placesOf(quiet, prepared.cassettes), (scratch) =>
      passRateOfHidden(
        { ...quiet, io: { ...quiet.io, env: hiddenEnvOf(quiet.io.env, scratch) } },
        prepared,
      ),
    );
  } catch {
    throw new HoldoutUnavailableError(HoldoutRefusal.RunFailed);
  }
};
