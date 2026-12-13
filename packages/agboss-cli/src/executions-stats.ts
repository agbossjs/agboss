import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  computeStartExpectations,
  expectationSnapshotOf,
  historyRecordsOf,
  openExecutionHistory,
  sampleOfRecord,
  type ExpectationSample,
  type OpenedExecutionHistory,
} from "@agboss/core/internal";
import type { StartExpectationStats } from "@agboss/core";
import { loadCliApplication } from "./cli/cli-application.js";
import { textOption, type CommandContext, type CommandOutcome } from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";

/**
 * `agboss executions stats (--tenant <id> | --all-tenants) [--window 7d] [--max-samples 1000]
 * [--build current|<id>|all] [--profile <list>] [--output <file>]` (#1550): the expected p50 / p95 / p99 of
 * each start's active time, output tokens and spend, read from the kept executions' tree summaries —
 * numbers only: no tenant id, no execution id, no value of an execution in the file. A percentile whose
 * sample is too small is `null`. Opens the stores only: nothing runs.
 */

const COMMAND = "executions stats";
const EARLIEST = new Date("1970-01-01T00:00:00.000Z");
const LATEST = new Date("9999-12-31T23:59:59.999Z");
const UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** `7d`, `36h`, `90m`, `30s`, `500ms` as milliseconds. */
function windowOf(given: string | undefined): number | undefined {
  if (given === undefined) return undefined;
  const found = /^(\d+)(ms|s|m|h|d)$/u.exec(given);
  const per = found === null ? undefined : UNITS[found[2] as keyof typeof UNITS];
  if (found === null || per === undefined || Number(found[1]) === 0)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `option --window needs a duration like 7d, 36h or 90m, got "${given}"`,
    );
  return Number(found[1]) * per;
}

/** `--max-samples`: a whole number from 1. */
function maxSamplesOf(given: string | undefined): number | undefined {
  if (given === undefined) return undefined;
  const count = Number(given);
  if (Number.isInteger(count) && count >= 1) return count;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --max-samples needs a whole number from 1, got "${given}"`,
  );
}

/** The samples of every kept execution of the tenant (all of them: the query windows them). */
async function samplesOf(
  opened: OpenedExecutionHistory,
  tenantId: string | undefined,
): Promise<readonly ExpectationSample[]> {
  const samples: ExpectationSample[] = [];
  for await (const record of historyRecordsOf(opened.history, {
    tenantId,
    from: EARLIEST,
    to: LATEST,
  })) {
    const sample = sampleOfRecord(record);
    if (sample !== undefined) samples.push(sample);
  }
  return samples;
}

/** The stats the options ask of the opened history. */
async function computedOf(
  context: CommandContext,
  opened: OpenedExecutionHistory,
  tenantId: string | undefined,
  nowMs: number,
): Promise<readonly StartExpectationStats[]> {
  const windowMs = windowOf(textOption(context.values, "window"));
  const maxSamples = maxSamplesOf(textOption(context.values, "max-samples"));
  const profile = textOption(context.values, "profile");
  return computeStartExpectations(
    await samplesOf(opened, tenantId),
    {
      build: textOption(context.values, "build") ?? "current",
      ...(windowMs === undefined ? {} : { windowMs }),
      ...(maxSamples === undefined ? {} : { maxSamples }),
      ...(profile === undefined ? {} : { profile: opened.profile }),
    },
    { source: "execution-history", nowMs, snapshotHash: opened.snapshotHash },
  );
}

/** The command: opens the history, computes, and writes the file or prints the stats. */
export async function executionStats(
  context: CommandContext,
  tenantId: string | undefined,
): Promise<CommandOutcome> {
  const { application } = await loadCliApplication(context);
  const opened = await openExecutionHistory(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
    command: `agboss ${COMMAND}`,
  });
  try {
    if (!opened.isKept)
      throw new CliError(
        "language",
        "records.not-kept",
        `${opened.application} keeps no execution records: set @Application({ retention: { executionRecords } }) to keep them`,
      );
    const nowMs = Date.now();
    const stats = await computedOf(context, opened, tenantId, nowMs);
    const snapshot = expectationSnapshotOf({
      application: opened.application,
      generatedAt: new Date(nowMs),
      source: "execution-history",
      snapshotHash: opened.snapshotHash,
      stats,
    });
    const output = textOption(context.values, "output");
    if (output === undefined) return { result: snapshot };
    const file = resolve(context.io.cwd, output);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);
    context.say(`stats: ${String(stats.length)} starts → ${output}`);
    return { result: { starts: stats.length, file: output }, created: [output] };
  } finally {
    await opened.close();
  }
}
