import { readFileSync } from "node:fs";
import {
  exportedRecordOfJson,
  type ExecutionHistoryRecord,
  type ExecutionHistoryRepository,
} from "@agboss/core/stores";
import { CliError } from "../cli/errors.js";
import { resolve } from "node:path";
import { ExecutionHistoryStatus, type ExportedExecutionRecord } from "@agboss/core";
import { historyRecordsOf, openExecutionHistory } from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import { textOption, type CommandContext } from "../cli/context.js";
import { commandOf, type Reading } from "./mine-options.js";

/** The records of an export file, each line checked whole; a line that is no record names itself. */
export function* recordsOfFile(file: string): Generator<ExportedExecutionRecord> {
  const lines = readFileSync(file, "utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new CliError(
        "language",
        "records.unreadable",
        `${file} line ${String(index + 1)} is not JSON`,
      );
    }
    try {
      yield exportedRecordOfJson(parsed);
    } catch {
      throw new CliError(
        "language",
        "records.unreadable",
        `${file} line ${String(index + 1)} is not an execution record of this version: export again with agboss executions export`,
      );
    }
  }
}

/** Whether a record of an export is inside the reading: its window, workflow, tenant, and running or not. */
const isRead = (record: ExecutionHistoryRecord, reading: Reading): boolean => {
  const at = Date.parse(record.startedAt);
  return (
    at >= reading.from.getTime() &&
    at < reading.to.getTime() &&
    (reading.workflow === undefined || record.workflow.name === reading.workflow) &&
    (reading.tenantId === undefined || record.tenantId === reading.tenantId) &&
    (reading.includeRunning || record.status !== ExecutionHistoryStatus.Running)
  );
};

/** The records of a reading, and — when they come from the live history — the history itself, still open. */
export interface OpenedRecords {
  readonly records: AsyncGenerator<ExecutionHistoryRecord>;
  /** The live history; `undefined` for an export file (nothing to write to). */
  readonly history: ExecutionHistoryRepository | undefined;
  readonly close: () => Promise<void>;
}

/** The live history's records of the reading, oldest start first; the history stays open until `close`. */
async function openLive(context: CommandContext, reading: Reading): Promise<OpenedRecords> {
  const { application } = await loadCliApplication(context);
  const opened = await openExecutionHistory(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
    command: `agboss ${commandOf(context)}`,
  });
  if (!opened.isKept) {
    await opened.close();
    throw new CliError(
      "language",
      "records.not-kept",
      `${opened.application} keeps no execution records: set @Application({ retention: { executionRecords } }) to keep them`,
    );
  }
  return {
    records: historyRecordsOf(opened.history, reading),
    history: opened.history,
    close: () => opened.close(),
  };
}

/** The export file's records of the reading, oldest start first. */
function* fileRecords(file: string, reading: Reading): Generator<ExecutionHistoryRecord> {
  const all = [...recordsOfFile(file)].sort((left, right) =>
    left.startedAt.localeCompare(right.startedAt),
  );
  for (const record of all) if (isRead(record, reading)) yield record;
}

/** The records of the live history or the file, inside the reading's window; the live history is left open for the caller to write to (`score-traces --mark-anomalies`). */
export async function openRecordsOf(
  context: CommandContext,
  reading: Reading,
): Promise<OpenedRecords> {
  const records = textOption(context.values, "records");
  if (records === undefined) return openLive(context, reading);
  async function* read(): AsyncGenerator<ExecutionHistoryRecord> {
    await Promise.resolve();
    yield* fileRecords(resolve(context.io.cwd, records ?? ""), reading);
  }
  return { records: read(), history: undefined, close: () => Promise.resolve() };
}

/** The records of the live history or the file, oldest start first, inside the reading's window. */
export async function* recordsOf(
  context: CommandContext,
  reading: Reading,
): AsyncGenerator<ExecutionHistoryRecord> {
  const opened = await openRecordsOf(context, reading);
  try {
    yield* opened.records;
  } finally {
    await opened.close();
  }
}
