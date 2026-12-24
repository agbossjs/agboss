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
import { remoteClientOf } from "./operator/open-surface.js";
import { isRemote } from "./operator/remote-options.js";
import { statsOf, type InstanceStats } from "./operator/remote-records.js";

/**
 * `agboss executions stats (--tenant <id> | --all-tenants) [--window 7d] [--max-samples 1000]
 * [--build current|<id>|all] [--profile <list>] [--output <file>]` (#1550): the expected p50 / p95 / p99 of
 * each start's active time, output tokens and spend, read from the kept executions' tree summaries —
 * numbers only: no tenant id, no execution id, no value of an execution in the file. A percentile whose
 * sample is too small is `null`. Opens the stores only: nothing runs.
 */

/** A refusal of an option, in the words of this command (a function, so no constant stands for a mutant to hide in). */
const refused = (option: string, why: string): CliError =>
  usageError("executions stats", "usage.option-value", `option --${option} needs ${why}`);

/** `7d`, `36h`, `90m`, `30s`, `500ms` as milliseconds. */
function windowOf(given: string | undefined): number | undefined {
  if (given === undefined) return undefined;
  const found = /^(\d+)(ms|s|m|h|d)$/u.exec(given);
  if (found === null || Number(found[1]) === 0)
    throw refused("window", `a duration like 7d, 36h or 90m, got "${given}"`);
  const units = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return Number(found[1]) * units[found[2] as keyof typeof units];
}

/** `--max-samples`: a whole number from 1. */
function maxSamplesOf(given: string | undefined): number | undefined {
  if (given === undefined) return undefined;
  const count = Number(given);
  if (Number.isInteger(count) && count >= 1) return count;
  throw refused("max-samples", `a whole number from 1, got "${given}"`);
}

/** The samples of every kept execution of the tenant (all of them: the query windows them). */
async function samplesOf(
  opened: OpenedExecutionHistory,
  tenantId: string | undefined,
): Promise<readonly ExpectationSample[]> {
  const records = historyRecordsOf(opened.history, {
    tenantId,
    from: new Date(0),
    to: new Date(8.64e15),
  });
  // Stryker disable next-line ArrayDeclaration: equivalent: a value that is no sample has no end time, and is never in a window
  const samples: ExpectationSample[] = [];
  for await (const record of records) {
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
  return computeStartExpectations(
    await samplesOf(opened, tenantId),
    {
      build: textOption(context.values, "build") ?? "current",
      windowMs: windowOf(textOption(context.values, "window")),
      maxSamples: maxSamplesOf(textOption(context.values, "max-samples")),
      profile: textOption(context.values, "profile") === undefined ? undefined : opened.profile,
    },
    { source: "execution-history", nowMs, snapshotHash: opened.snapshotHash },
  );
}

/** Whose figures they are when they are not the application's: one instance's, over the time it has seen. */
interface OfInstance {
  readonly scope: "instance";
  readonly instance: Omit<InstanceStats, "stats">;
}

/** The snapshot as the result, or in the file `--output` names; `of` goes with the figures into both. */
function written(
  context: CommandContext,
  figures: ReturnType<typeof expectationSnapshotOf>,
  of?: OfInstance,
): CommandOutcome {
  const output = textOption(context.values, "output");
  const snapshot = { ...figures, ...of };
  if (output === undefined) return { result: snapshot };
  const file = resolve(context.io.cwd, output);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);
  const starts = snapshot.stats.length;
  context.say(`stats: ${String(starts)} starts → ${output}`);
  return { result: { starts, file: output, ...of }, created: [output] };
}

/**
 * The stats of `--remote` (#1626): what the answering instance has in its window of ended executions. It is one instance
 * and not the cluster, which the text, the result and the file say; the snapshot names the host where a local one names the
 * application.
 */
async function remoteStats(
  context: CommandContext,
  tenantId: string | undefined,
): Promise<CommandOutcome> {
  const window = windowOf(textOption(context.values, "window"));
  const maxSamples = maxSamplesOf(textOption(context.values, "max-samples"));
  const client = await remoteClientOf(context);
  const { stats, ...instance } = await statsOf(client, {
    ...(tenantId === undefined ? { allTenants: true } : { tenantId }),
    window: window === undefined ? undefined : textOption(context.values, "window"),
    maxSamples,
    build: textOption(context.values, "build"),
  });
  const snapshot = expectationSnapshotOf({
    application: new URL(client.target.base).host,
    generatedAt: new Date(),
    source: "execution-history",
    stats,
  });
  const { from, to } = instance.window;
  context.say(
    `one instance only, not the whole cluster: ${instance.instanceId} (running since ${instance.startedAt}), executions that ended on it from ${from} to ${to}`,
  );
  return written(context, snapshot, { scope: "instance", instance });
}

/** The command: opens the history, computes, and writes the file or gives the stats. */
export async function executionStats(
  context: CommandContext,
  tenantId: string | undefined,
): Promise<CommandOutcome> {
  if (isRemote(context)) return remoteStats(context, tenantId);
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
    const nowMs = Date.now();
    const stats = await computedOf(context, opened, tenantId, nowMs);
    const snapshot = expectationSnapshotOf({
      application: opened.application,
      generatedAt: new Date(nowMs),
      source: "execution-history",
      snapshotHash: opened.snapshotHash,
      stats,
    });
    return written(context, snapshot);
  } finally {
    await opened.close();
  }
}
