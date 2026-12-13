import {
  ProfileError,
  loadEvalSuites,
  ShadowBoundaryError,
  SpendMeter,
  shadowReplay,
  type ShadowJudge,
  type ShadowReplayRun,
} from "@agboss/core/internal";
import type { ExecutionHistoryRecord } from "@agboss/core/stores";
import type { Class } from "@agboss/core";
import { loadCliApplication } from "../cli/cli-application.js";
import { loadOptions, type CommandContext, type CommandOutcome } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { openRecordsOf } from "./mine-records.js";
import { writeOutputFile } from "./output-file.js";
import { COMMAND, shadowOptionsOf, type ShadowOptions } from "./shadow-options.js";
import { shadowLines } from "./shadow-lines.js";
import { shadowBudgetFailureOf, shadowReportOf } from "./shadow-report.js";
import { shadowJudgesOf } from "./shadow-judges.js";
import { surrogateSaltOverride } from "./surrogate-salt.js";

/**
 * `agboss eval shadow-replay [--profile <candidate>] (--records <export.jsonl> | --tenant <id> | --all-tenants)
 * [--workflow <name>] [--since <ISO>] [--until <ISO>] [--limit <N>] [--sample <0..1>] [--concurrency <N>]
 * (--max-spend <usd> | --max-tokens <n>) [--report <file.json>]` (#1477): kept production executions — from an export, or
 * read-only from the live history — replayed through the candidate build in a frozen world (no request but a
 * `@ModelProvider`'s, no write to a production store), each classified as a `ShadowDivergenceKind`. A diagnostic: exit 0
 * with the divergences in the report; the cap stopping it before every selected record ran is exit 8.
 */

/** Every kept execution of the reading; the live history is open only while it is read, and only read. */
async function recordsOf(
  context: CommandContext,
  options: ShadowOptions,
): Promise<ExecutionHistoryRecord[]> {
  const opened = await openRecordsOf(context, options.reading);
  try {
    const records: ExecutionHistoryRecord[] = [];
    for await (const record of opened.records) records.push(record);
    return records;
  } finally {
    await opened.close();
  }
}

/** The replays; a profile that is no profile is a usage error, a build that left its frozen world is blocked. */
async function replayedOf(
  context: CommandContext,
  application: Class,
  records: readonly ExecutionHistoryRecord[],
  options: ShadowOptions,
  meter: SpendMeter,
  judges: ReadonlyMap<string, readonly ShadowJudge[]> | undefined,
): Promise<ShadowReplayRun> {
  try {
    return await shadowReplay({
      application,
      build: { profile: options.profile, processEnv: context.io.env },
      records,
      limit: options.limit,
      sample: options.sample,
      concurrency: options.concurrency,
      meter,
      saltOverride: surrogateSaltOverride(context),
      ...(judges === undefined ? {} : { judges }),
    });
  } catch (error) {
    if (error instanceof ProfileError)
      throw usageError(COMMAND, "usage.option-value", `option --profile: ${error.message}`);
    if (error instanceof ShadowBoundaryError)
      throw new CliError(
        "eval-blocked",
        "eval.network-blocked",
        `the candidate reached ${error.miss.boundary} ${error.miss.name} while it was built, before any replay: nothing was replayed`,
      );
    throw error;
  }
}

export async function evalShadowReplayCommand(context: CommandContext): Promise<CommandOutcome> {
  const options = shadowOptionsOf(context);
  const loaded = await loadCliApplication(context);
  const records = await recordsOf(context, options);
  const meter = new SpendMeter({
    ...(options.maxSpendUsd === undefined ? {} : { maxSpendUsd: options.maxSpendUsd }),
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
  });
  const judges = options.judges
    ? shadowJudgesOf(await loadEvalSuites(loaded.application, loadOptions(context)))
    : undefined;
  const run = await replayedOf(context, loaded.application, records, options, meter, judges);
  const report = shadowReportOf(run, meter.report(), options.profile, options.judges);
  shadowLines(report).forEach(context.say);
  const { report: path } = options;
  if (path !== undefined) {
    writeOutputFile(context, path, `${JSON.stringify(report, null, 2)}\n`);
    context.say(`report → ${path}`);
  }
  const failure = shadowBudgetFailureOf(report);
  return {
    result: report,
    ...(path === undefined ? {} : { created: [path] }),
    ...(report.judges?.length === 0
      ? {
          warnings: [
            "--judges: no eval suite judges a replayed start, so no pass rate was compared",
          ],
        }
      : {}),
    ...(failure === undefined ? {} : { failure }),
  };
}
