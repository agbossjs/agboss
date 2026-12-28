import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
  type ExportedExecutionRecord,
} from "@agboss/core";
import { executionHistoryRecordOfJson } from "@agboss/core/stores";
import { textOption, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { recordsOfFile } from "../eval/mine-records.js";
import { notFound } from "../executions-shared.js";
import { remoteClientOf } from "../operator/open-surface.js";
import { encoded, foundOr404 } from "../operator/remote-calls.js";
import { isRemote } from "../operator/remote-options.js";
import { FORK } from "./fork-request.js";

/**
 * Where the records of a fork come from when it is not the application's own stores (#1621): the source and, for its
 * memory, the earlier executions of its thread. A file is one such source (`--records`); a control plane (#1626,
 * `--remote <url>`: `GET /control/v1/executions/:id` and the thread's earlier ones) is another behind this same type.
 * Either way the fork runs here, and a record is data: it never says who may read it. A live fork takes a file's record only
 * under the application's seal; one read from a control plane stays a dry run.
 */
export type ForkRecordsReader = (source: {
  readonly executionId: string;
  readonly tenantId: string | undefined;
}) => Promise<readonly ExportedExecutionRecord[]>;

const unreadable = (message: string): CliError =>
  new CliError("language", "records.unreadable", message);

/** Validates and normalizes a record returned by the control plane (restoring ISO strings converted to Date by envelope revival). */
function readRemoteRecord(raw: unknown, what: string): ExecutionHistoryRecord {
  try {
    return executionHistoryRecordOfJson(JSON.parse(JSON.stringify(raw)));
  } catch {
    throw unreadable(`the control plane returned an unreadable execution record for ${what}`);
  }
}

const canLoadThreadHistory = (source: ExecutionHistoryRecord): boolean =>
  source.status !== ExecutionHistoryStatus.Running &&
  source.payloadCompacted !== true &&
  source.checkpointUnreadable !== true &&
  // Stryker disable next-line ConditionalExpression: equivalent: executionHistoryRecordOfJson validates threadId with z.string()
  typeof source.threadId === "string" &&
  source.threadId !== "";

const nextCursorOf = (value: unknown, threadId: string, seen: Set<string>): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "" || seen.has(value))
    throw unreadable(`the control plane returned an unreadable cursor for thread ${threadId}`);
  seen.add(value);
  return value;
};

/** Reads every page of a thread's history from the control plane, keeping only prior records of the source's tenant. */
async function readThreadHistory(
  client: Awaited<ReturnType<typeof remoteClientOf>>,
  source: ExecutionHistoryRecord,
  tenantId: string | undefined,
): Promise<ExecutionHistoryRecord[]> {
  const seen = new Set<string>();
  const prior: ExecutionHistoryRecord[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await client.call<{ readonly items?: unknown; readonly nextCursor?: unknown }>({
      method: "GET",
      path: "/executions",
      query: {
        threadId: source.threadId,
        compact: false,
        tenantId: tenantId ?? source.tenantId,
        ...(cursor === undefined ? {} : { cursor }),
      },
    });
    if (!Array.isArray(page.items))
      throw unreadable(
        `the control plane returned an unreadable thread listing for ${source.threadId}`,
      );
    for (const item of page.items) {
      const record = readRemoteRecord(item, `thread ${source.threadId}`);
      if (record.tenantId === source.tenantId && record.executionId !== source.executionId)
        prior.push(record);
    }
    cursor = nextCursorOf(page.nextCursor, source.threadId, seen);
    if (cursor === undefined) return prior;
  }
}

/** The source record and its thread's records from a remote control plane (`GET /control/v1/executions/:id` and `?threadId=...`). */
const recordsFromRemote =
  (context: CommandContext): ForkRecordsReader =>
  async ({ executionId, tenantId }) => {
    const client = await remoteClientOf(context, { allowLocalOptions: true });
    const raw = await foundOr404<unknown>(client, {
      method: "GET",
      path: `/executions/${encoded(executionId)}`,
      query: { tenantId },
    });
    if (raw === undefined) throw notFound(executionId);
    const source = readRemoteRecord(raw, executionId);
    if (tenantId !== undefined && source.tenantId !== tenantId)
      throw unreadable(
        `the control plane returned execution ${executionId} for a different tenant than requested`,
      );
    if (!canLoadThreadHistory(source)) return [source];
    return [source, ...(await readThreadHistory(client, source, tenantId))];
  };

/** The records of an export (`agboss executions export`), once it holds the source exactly one time. */
const recordsIn =
  (path: string, file: string): ForkRecordsReader =>
  ({ executionId, tenantId }) => {
    const records = [...recordsOfFile(file)].filter(
      (one) => tenantId === undefined || one.tenantId === tenantId,
    );
    const found = records.filter((one) => one.executionId === executionId);
    if (found.length === 0) throw notFound(executionId);
    if (found.length > 1)
      throw usageError(
        FORK,
        "records.ambiguous-execution",
        `${path} holds this execution ${String(found.length)} times: name its tenant with --tenant <id>, or export it once`,
      );
    return Promise.resolve(records);
  };

/** The reader the options name; `undefined` for the application's own stores. */
export function recordsReaderOf(context: CommandContext): ForkRecordsReader | undefined {
  const path = textOption(context.values, "records");
  if (isRemote(context)) {
    if (path !== undefined)
      throw usageError(FORK, "usage.option-conflict", "pass --remote or --records, not both");
    return recordsFromRemote(context);
  }
  if (path === undefined) return undefined;
  const file = resolve(context.io.cwd, path);
  if (!existsSync(file))
    throw usageError(FORK, "input.file-not-found", `option --records: ${path} does not exist`);
  return recordsIn(path, file);
}
