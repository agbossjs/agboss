import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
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
import { executionStats } from "./executions-stats.js";
import { executionsRead, isRead } from "./executions-read.js";
import { remoteClientOf } from "./operator/open-surface.js";
import { isRemote } from "./operator/remote-options.js";
import { exportedTo } from "./operator/remote-records.js";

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

/** What the export says: how many records of whom are where. */
function exported(
  context: CommandContext,
  { tenantId }: HistoryExportQuery,
  out: string,
  records: number,
): CommandOutcome {
  context.say(`records: ${String(records)} executions (${tenantId ?? "every tenant"}) → ${out}`);
  return { result: { records, tenantId: tenantId ?? null, file: out }, created: [out] };
}

/** The export of `--remote` (#1626): the control plane's lines, in the same file a local export writes. */
async function remoteExport(
  context: CommandContext,
  query: HistoryExportQuery,
  out: string,
): Promise<CommandOutcome> {
  const { tenantId, from, to, includeRunning } = query;
  const client = await remoteClientOf(context);
  const records = await exportedTo(
    client,
    {
      ...(tenantId === undefined ? { allTenants: true } : { tenantId }),
      ...(from === EARLIEST ? {} : { since: from.toISOString() }),
      ...(to === LATEST ? {} : { until: to.toISOString() }),
      ...(includeRunning === true ? { includeRunning } : {}),
    },
    resolve(context.io.cwd, out),
  );
  return exported(context, query, out, records);
}

export const handle: CommandHandler = async (context) => {
  // list, get, audit, outbound, pending-outbound, feedback: the operator surface's reads (#1624)
  if (isRead(context.positionals[0])) return executionsRead(context);
  if (context.positionals[0] === "watch")
    return (await import("./executions/watch.js")).executionWatch(context);
  if (context.positionals[0] === "stats" && context.positionals.length === 1)
    return executionStats(context, tenantOf(context));
  if (context.positionals[0] !== "export" || context.positionals.length > 1)
    throw usageError(
      "executions",
      "usage.missing-argument",
      'expected "agboss executions <list|get|audit|outbound|pending-outbound|feedback|watch|export|stats> …"',
    );
  const query = queryOf(context);
  const out = requiredText(context.values, "out");
  if (isRemote(context)) return remoteExport(context, query, out);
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
    return exported(context, query, out, await writeRecords(opened, query, file));
  } finally {
    await opened.close();
  }
};
