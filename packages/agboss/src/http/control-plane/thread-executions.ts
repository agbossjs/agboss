import { openedCursor, queryHashOf, sealedCursor } from "../../app/query-cursor.js";
import { MAX_LIMIT } from "../../application/execution-listing.js";
import { withoutReports } from "../../infrastructure/execution-history-owed.js";
import {
  comparePositions,
  DEFAULT_HISTORY_LIMIT,
  historyCursorOf,
  historyPositionOf,
  positionOfRecord,
  type HistoryPosition,
} from "../../infrastructure/execution-history-search.js";
import {
  ExecutionHistoryRepository,
  type ExecutionHistoryRecord,
} from "../../infrastructure/execution-history.repository.js";
import { ControlPlaneRefusal } from "./refusal.js";
import type { RouteContext } from "./route-types.js";
import { requireKeptRecords, tenantOf } from "./scope.js";

const invalidQuery = (message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(400, "control.query-invalid", message);

const threadLimitOf = (limit: unknown): number => {
  const pageSize = limit === undefined ? DEFAULT_HISTORY_LIMIT : limit;
  if (
    typeof pageSize !== "number" ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_LIMIT
  )
    throw invalidQuery(`limit is a whole number from 1 to ${String(MAX_LIMIT)}`);
  return pageSize;
};

const threadAfterOf = (cursor: unknown, hash: string): HistoryPosition | undefined => {
  if (cursor === undefined) return undefined;
  if (typeof cursor !== "string" || cursor === "")
    throw invalidQuery("a cursor is the nextCursor of a page before: a non-empty text");
  const opened = openedCursor(cursor, hash);
  if (opened.problem !== undefined) throw invalidQuery(opened.problem);
  try {
    return historyPositionOf(opened.storeCursor);
  } catch (error) {
    if (error instanceof RangeError)
      throw invalidQuery("a cursor is the nextCursor of a page before, as the store gave it");
    throw error;
  }
};

/** Paged read for `GET /executions?threadId=` over the existing `findAllByTenantIdAndThreadId` contract. */
export async function listThreadExecutions(
  context: RouteContext,
  threadId: string,
  asked: Record<string, unknown>,
  format: (items: readonly ExecutionHistoryRecord[]) => unknown,
): Promise<{ readonly items: unknown; readonly nextCursor?: string }> {
  const { limit, cursor, ...rest } = asked;
  const all = context.query.get("allTenants");
  if ((all !== null && all !== "false") || Object.keys(rest).length > 0)
    throw invalidQuery("threadId takes only tenantId, compact, limit and cursor");
  const tenantId = tenantOf(context);
  const pageSize = threadLimitOf(limit);
  const hash = queryHashOf({ scope: tenantId, threadId });
  const after = threadAfterOf(cursor, hash);
  requireKeptRecords(context);
  const history = context.app.resolve(ExecutionHistoryRepository);
  const found = await history.findAllByTenantIdAndThreadId(tenantId, threadId);
  const ordered = found
    .map((record) => ({ record, position: positionOfRecord(record) }))
    .sort((left, right) => comparePositions(left.position, right.position))
    .filter((one) => after === undefined || comparePositions(one.position, after) > 0);
  const slice = ordered.slice(0, pageSize);
  const last = slice.at(-1);
  const items = format(slice.map((one) => withoutReports(one.record)));
  return ordered.length > pageSize && last !== undefined
    ? { items, nextCursor: sealedCursor(historyCursorOf(last.position), hash) }
    : { items };
}
