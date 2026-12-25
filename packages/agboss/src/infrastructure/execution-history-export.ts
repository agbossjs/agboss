import type { Page } from "../app/page.js";
import { withoutReports } from "./execution-history-owed.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
  type ExecutionHistoryRepository,
} from "./execution-history.repository.js";

/**
 * The export of kept executions (#401 PR 1, `agboss executions export`): JSON Lines, one record per
 * line, each self-describing — `{ "kind": "agboss.execution-record", "schema": 1, …record }` — so
 * a reader recognises the file by its lines, not by its name or folder. The records are masked as
 * they were kept.
 */

/** The marker of an exported record. */
export const EXECUTION_RECORD_KIND = "agboss.execution-record";

/** The version of an exported record's shape. */
export const EXECUTION_RECORD_SCHEMA = 1;

/** Which kept records an export reads: one tenant's, or every tenant's, started in `[from, to)`. */
export interface HistoryExportQuery {
  /** The tenant; `undefined` = every tenant (`--all-tenants`). */
  readonly tenantId: string | undefined;
  readonly from: Date;
  readonly to: Date;
  /** Also the header rows of executions still running (#1030); none without it. */
  readonly includeRunning?: boolean;
  /** Only the executions of this workflow (#1030). */
  readonly workflow?: string;
}

/** Every status but `Running`: what a reading of the history takes unless it asks for the running too. */
const ENDED_OR_RESTING: readonly ExecutionHistoryStatus[] = Object.values(
  ExecutionHistoryStatus,
).filter((status) => status !== ExecutionHistoryStatus.Running);

const keepingNone = new WeakSet<object>();

/** Marks the instance of this application context as one that keeps no execution records (`retention.executionRecords` unset). */
export function markKeepsNoRecords(application: object): void {
  keepingNone.add(application);
}

/** Whether it keeps none: what its history answers is then no fact about what ran. */
export const keepsNoRecords = (application: object): boolean => keepingNone.has(application);

/** How many records one page reads. */
const PAGE_SIZE = 500;

/** One exported line: the marker, the record and its seal (`sealOfRecord`), when the application has a key to make one. */
export const exportedRecordLine = (record: ExecutionHistoryRecord, seal?: string): string =>
  JSON.stringify({ kind: EXECUTION_RECORD_KIND, schema: EXECUTION_RECORD_SCHEMA, ...record, seal });

/** The records of `query`, oldest start first, read page by page by the store's keyset. */
export async function* historyRecordsOf(
  history: ExecutionHistoryRepository,
  query: HistoryExportQuery,
): AsyncGenerator<ExecutionHistoryRecord> {
  let cursor: string | undefined;
  do {
    const { from, to, tenantId, workflow } = query;
    const page: Page<ExecutionHistoryRecord> = await history.query({
      from,
      to,
      tenantId,
      workflow,
      ...(query.includeRunning === true ? {} : { status: ENDED_OR_RESTING }),
      limit: PAGE_SIZE,
      cursor,
    });
    yield* page.items.map(withoutReports);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
}
