import {
  EvalWorkers,
  ProfileError,
  refuseLiveRepeats,
  runSuiteOn,
  type BuiltApplication,
  type EvalRunOptions,
  type FoundEvalSuite,
  type JudgeGateTrigger,
} from "@agboss/core/internal";
import type { EvalBudgetReport, EvalRunReport } from "@agboss/core/eval";
import type { Class } from "@agboss/core";
import type { CliApplication } from "../cli/cli-application.js";
import type { CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { gateWarningsOf } from "./judge-gate-cli.js";
import { familyWarningsOf } from "./matrix-family.js";
import { isHalted, ProfileStatus, statusOf } from "./matrix-budget.js";
import { commandOf, profileContextOf } from "./matrix-profiles.js";
import { replaySessionOf } from "./replay-cli.js";
import type { AttestedCache } from "./cache-attestation.js";
import { runOptionsOf, runsOf } from "./run-options.js";
import { buildOf, meterOf, runningOf, type Shared } from "./run-shared.js";

/** The runs of `agboss eval matrix` (#1476): each profile's application built, then each profile's suites run on one shared meter. */

/** One profile's application, built as `eval run --profile` builds it. */
export interface ProfileBuild {
  readonly profile: string;
  readonly built: BuiltApplication;
}

/** Every profile's application, built before anything runs: an unknown or broken profile ends the matrix at $0 (usage, exit 2). */
export async function buildProfiles(
  context: CommandContext,
  application: Class,
  profiles: readonly string[],
): Promise<readonly ProfileBuild[]> {
  const builds: ProfileBuild[] = [];
  try {
    for (const profile of profiles)
      builds.push({ profile, built: await buildOne(context, application, profile) });
  } catch (error) {
    await closeProfiles(builds);
    throw error;
  }
  return builds;
}

async function buildOne(
  context: CommandContext,
  application: Class,
  profile: string,
): Promise<BuiltApplication> {
  try {
    return await buildOf(profileContextOf(context, profile), application, undefined);
  } catch (error) {
    if (error instanceof ProfileError)
      throw usageError(
        commandOf(),
        "usage.option-value",
        `option --profiles names "${profile}": ${error.message}`,
      );
    throw error;
  }
}

/** Closes every built application. */
export async function closeProfiles(builds: readonly ProfileBuild[]): Promise<void> {
  for (const one of builds) await one.built.app.close();
}

/** What one profile's run is given beyond the suites. */
export interface MatrixInput {
  readonly context: CommandContext;
  readonly loaded: CliApplication;
  readonly builds: readonly ProfileBuild[];
  readonly suites: readonly FoundEvalSuite[];
  readonly concurrency: number;
  readonly trigger: JudgeGateTrigger;
  /** The replay cache's window and attestation; `0`: none. */
  readonly replay: { readonly ttlMs: number; readonly attested: AttestedCache };
}

/** One profile's run: how far it got, the suites' artifacts, what it warned of. */
export interface ProfileRun {
  readonly profile: string;
  readonly status: ProfileStatus;
  readonly reports: readonly EvalRunReport[];
  readonly warnings: readonly string[];
}

/** The matrix's runs, base first, and what the shared meter counted. */
export interface MatrixRan {
  readonly runs: readonly ProfileRun[];
  readonly budget?: EvalBudgetReport;
}

/** One profile's suites, one after the other: the cap stops the later ones first. */
async function runProfile(
  input: MatrixInput,
  build: ProfileBuild,
  shared: Pick<Shared, "meter" | "workers">,
): Promise<ProfileRun> {
  const context = profileContextOf(input.context, build.profile);
  const options: EvalRunOptions = runOptionsOf(context, runsOf(context), undefined);
  const replay =
    input.replay.ttlMs > 0
      ? await replaySessionOf(context, input.loaded, input.suites, {
          ttlMs: input.replay.ttlMs,
          chaos: undefined,
          attested: input.replay.attested,
        })
      : undefined;
  const reports: EvalRunReport[] = [];
  const warnings: string[] = [];
  let missed = 0;
  for (const found of input.suites) {
    if (isHalted(shared.meter)) {
      missed += 1;
      continue;
    }
    // the judges verify on this profile's models before they score (#871), each profile on its own
    const gate = await gateWarningsOf(
      context,
      build.built,
      found,
      input.loaded.application,
      input.trigger,
    );
    warnings.push(...gate.map((line) => `${build.profile}: ${line}`));
    const report = await runSuiteOn(
      build.built,
      found.suite,
      runningOf(options, { ...shared, replay }, found),
    );
    reports.push(report);
    warnings.push(...familyWarningsOf(build.profile, report));
  }
  return {
    profile: build.profile,
    status: statusOf(reports, missed),
    reports,
    warnings: [...build.built.app.warnings.map((line) => `${build.profile}: ${line}`), ...warnings],
  };
}

/**
 * Every profile's suites on ONE `SpendMeter` (`--max-spend`, `--max-tokens`): the base first, then each candidate. Once the
 * meter is reached no profile starts and no suite starts — the profiles left are `Skipped`, never run on what is left.
 */
export async function runMatrix(input: MatrixInput): Promise<MatrixRan> {
  // a live suite runs once per profile: its effects would happen for real as many times (#884)
  for (const { suite } of input.suites)
    refuseLiveRepeats(input.loaded.application, suite, input.builds.length);
  const meter = meterOf(runOptionsOf(input.context, runsOf(input.context), undefined));
  const shared = { meter, workers: new EvalWorkers(input.concurrency) };
  const runs: ProfileRun[] = [];
  for (const build of input.builds)
    runs.push(
      isHalted(meter)
        ? { profile: build.profile, status: ProfileStatus.Skipped, reports: [], warnings: [] }
        : await runProfile(input, build, shared),
    );
  return { runs, ...(meter === undefined ? {} : { budget: meter.report() }) };
}
