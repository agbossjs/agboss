import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  computeStartExpectations,
  expectationSnapshotOf,
  sampleOfRecord,
  type ExpectationSample,
  exportedRecordLine,
  historyRecordsOf,
  openExecutionHistory,
  type HistoryExportQuery,
  type OpenedExecutionHistory,
} from "@agboss/core/internal";
import { loadCliApplication } from "./cli/cli-application.js";
import {
  flagOption,
  requiredText,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { tenantOptionOf, CliError, usageError } from "./cli/errors.js";

/**
 * `agboss executions export (--tenant <id> | --all-tenants) --out <file.jsonl> [--since <date>]
 * [--until <date>] ` (#401 PR 1): the application's kept root executions — its
 * `ExecutionHistoryRepository`, opened without running anything — as JSON Lines, one masked record
 * per line (`kind: "agboss.execution-record"`), oldest start first. A tenant is always named, or all
 * of them explicitly; an application that keeps none (no `retention.executionRecords`) is
 * `records.not-kept`.
 */

const COMMAND = "executions export";

/** The far ends of a period nobody gave. */
const EARLIEST = new Date("1970-01-01T00:00:00.000Z");
const LATEST = new Date("9999-12-31T23:59:59.999Z");

/** `--since` / `--until`: an ISO 8601 date or time. */
function dateOption(context: CommandContext, name: string, fallback: Date): Date {
  const given = textOption(context.values, name);
  if (given === undefined) return fallback;
  const at = new Date(given);
  if (!Number.isNaN(at.getTime())) return at;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `option --${name} needs an ISO 8601 date or time (2026-10-16 or 2026-10-16T09:00:00Z), got "${given}"`,
  );
}

/** Whose records: `--tenant <id>`, or `--all-tenants` — exactly one. */
function tenantOf(context: CommandContext): string | undefined {
  const tenant = tenantOptionOf(COMMAND, textOption(context.values, "tenant"));
  const isAll = flagOption(context.values, "all-tenants");
  if ((tenant === undefined) === isAll) return tenant;
  throw usageError(
    COMMAND,
    "records.tenant-required",
    "name the tenant whose records to export with --tenant <id>, or every tenant's with --all-tenants (one of them)",
  );
}

/** The query the options say. */
function queryOf(context: CommandContext): HistoryExportQuery {
  return {
    tenantId: tenantOf(context),
    from: dateOption(context, "since", EARLIEST),
    to: dateOption(context, "until", LATEST),
    includeRunning: flagOption(context.values, "include-running"),
  };
}

/** Writes every record of the query to `file`, one line each; how many. */
async function writeRecords(
  opened: OpenedExecutionHistory,
  query: HistoryExportQuery,
  file: string,
): Promise<number> {
  mkdirSync(dirname(file), { recursive: true });
  const handle = openSync(file, "w");
  let count = 0;
  try {
    for await (const record of historyRecordsOf(opened.history, query)) {
      writeSync(handle, `${exportedRecordLine(record)}\n`);
      count += 1;
    }
  } finally {
    closeSync(handle);
  }
  return count;
}

/** `7d`, `36h`, `90m`, `30s`, `500ms` as milliseconds. */
function windowOf(given: string | undefined): number | undefined {
  if (given === undefined) return undefined;
  const found = /^(\d+)(ms|s|m|h|d)$/u.exec(given);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
  const per = found === null ? undefined : unit[found[2] as keyof typeof unit];
  if (found === null || per === undefined || Number(found[1]) === 0)
    throw usageError(
      "executions stats",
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
    "executions stats",
    "usage.option-value",
    `option --max-samples needs a whole number from 1, got "${given}"`,
  );
}

/**
 * `agboss executions stats` (#1550): the expected p50 / p95 / p99 of each start's active time, output
 * tokens and spend, read from the kept `Finished` executions' tree summaries — numbers only: no tenant id,
 * no execution id, no value of an execution in the file.
 */
async function stats(context: CommandContext): Promise<CommandOutcome> {
  const tenantId = tenantOf(context);
  const { application } = await loadCliApplication(context);
  const profileName = textOption(context.values, "profile");
  const opened = await openExecutionHistory(application, {
    profile: profileName,
    processEnv: context.io.env,
    command: "agboss executions stats",
  });
  try {
    if (!opened.isKept)
      throw new CliError(
        "language",
        "records.not-kept",
        `${opened.application} keeps no execution records: set @Application({ retention: { executionRecords } }) to keep them`,
      );
    const given = textOption(context.values, "build") ?? "current";
    const samples: ExpectationSample[] = [];
    for await (const record of historyRecordsOf(opened.history, {
      tenantId,
      from: EARLIEST,
      to: LATEST,
    })) {
      const sample = sampleOfRecord(record);
      if (sample !== undefined) samples.push(sample);
    }
    const nowMs = Date.now();
    const windowMs = windowOf(textOption(context.values, "window"));
    const maxSamples = maxSamplesOf(textOption(context.values, "max-samples"));
    const computed = computeStartExpectations(
      samples,
      {
        build: given,
        ...(windowMs === undefined ? {} : { windowMs }),
        ...(maxSamples === undefined ? {} : { maxSamples }),
        ...(profileName === undefined ? {} : { profile: opened.profile }),
      },
      { source: "execution-history", nowMs, snapshotHash: opened.snapshotHash },
    );
    const snapshot = expectationSnapshotOf({
      application: opened.application,
      generatedAt: new Date(nowMs),
      source: "execution-history",
      snapshotHash: opened.snapshotHash,
      stats: computed,
    });
    const output = textOption(context.values, "output");
    if (output === undefined) {
      if (!context.json)
        computed.forEach((one) => {
          context.say(
            `${one.workflow} ${one.start} (${one.profile ?? "?"}): n=${String(one.sampleCount)}, p50 ${String(one.activeDurationMs.p50 ?? "unknown")} ms, p95 ${String(one.activeDurationMs.p95 ?? "unknown")} ms, p99 ${String(one.activeDurationMs.p99 ?? "unknown")} ms`,
          );
        });
      return { result: snapshot };
    }
    const file = resolve(context.io.cwd, output);
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    context.say(`stats: ${String(computed.length)} starts → ${output}`);
    return { result: { starts: computed.length, file: output }, created: [output] };
  } finally {
    await opened.close();
  }
}

export const handle: CommandHandler = async (context) => {
  if (context.positionals[0] === "stats" && context.positionals.length === 1) return stats(context);
  if (context.positionals[0] !== "export" || context.positionals.length > 1)
    throw usageError(
      "executions",
      "usage.missing-argument",
      'expected "agboss executions export …" or "agboss executions stats …"',
    );
  const query = queryOf(context);
  const out = requiredText(context.values, "out");
  const { application } = await loadCliApplication(context);
  const opened = await openExecutionHistory(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
  });
  try {
    if (!opened.isKept)
      throw new CliError(
        "language",
        "records.not-kept",
        `${opened.application} keeps no execution records: set @Application({ retention: { executionRecords } }) to keep them`,
      );
    const file = resolve(context.io.cwd, out);
    const records = await writeRecords(opened, query, file);
    const whose = query.tenantId ?? "every tenant";
    context.say(`records: ${String(records)} executions (${whose}) → ${out}`);
    return { result: { records, tenantId: query.tenantId ?? null, file: out }, created: [out] };
  } finally {
    await opened.close();
  }
};
