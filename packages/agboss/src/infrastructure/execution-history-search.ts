import { createHash } from "node:crypto";
import type { Page, PageQuery } from "../app/page.js";
import type {
  ExecutionHistoryRecord,
  ExecutionHistoryStatus,
} from "./execution-history.repository.js";

/**
 * What `ExecutionHistoryRepository.query` reads (#1030): the kept root executions filtered on the
 * store's side — by tenant, period, workflow, route, status, feedback and anomaly — and paged by
 * a keyset: the order is `(startedAt, tenantId, executionId)`, the cursor the position of the last
 * record of a page, so a record written or removed between two pages never makes another skipped or
 * repeated (an offset would).
 */

/** Which records a search reads, a page of them. */
export interface ExecutionHistorySearch extends PageQuery {
  /** Only this tenant's; none → every tenant's. */
  readonly tenantId?: string | undefined;
  /** Only those started at or after it. */
  readonly from: Date;
  /** Only those started before it. */
  readonly to: Date;
  /** Only the executions of the workflow of this name. */
  readonly workflow?: string | undefined;
  /** Only those that took this route (`routeSignatureOf` of their path). */
  readonly routeSignature?: string | undefined;
  /** Only those with one of these statuses. */
  readonly status?: readonly ExecutionHistoryStatus[] | undefined;
  /** `true`: only those with feedback; `false`: only those with none. */
  readonly hasFeedback?: boolean | undefined;
  /** `true`: only those marked as an anomaly; `false`: only those with no mark. */
  readonly hasAnomaly?: boolean | undefined;
}

/**
 * The signature of the route an execution took: a digest of the components its path went through,
 * in order — equal paths, equal signatures. A store keeps it beside the record, indexed.
 */
export const routeSignatureOf = (path: readonly string[]): string =>
  createHash("sha256").update(path.join("\u0000")).digest("hex").slice(0, 16);

/** The instant a record started, in UTC milliseconds: the keyset's first part. */
export const startedMillisecondsOf = (startedAt: string): number => {
  const at = Date.parse(startedAt);
  if (Number.isNaN(at)) throw new RangeError(`startedAt "${startedAt}" is not an ISO 8601 instant`);
  return at;
};

/** A position in the order of the history: where a page ended. */
export interface HistoryPosition {
  readonly startedMilliseconds: number;
  readonly tenantId: string;
  readonly executionId: string;
}

/** The cursor of a position: opaque text a caller hands back. */
export const historyCursorOf = (position: HistoryPosition): string =>
  Buffer.from(
    JSON.stringify([position.startedMilliseconds, position.tenantId, position.executionId]),
  ).toString("base64url");

/** The position a cursor names; a text no page gave is a `RangeError`, never a guess. */
export function historyPositionOf(cursor: string): HistoryPosition {
  const refused = (): never => {
    throw new RangeError("the cursor is not one a history query gave");
  };
  if (!/^[A-Za-z0-9_-]+$/u.test(cursor)) return refused();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return refused();
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return refused();
  const [milliseconds, tenantId, executionId] = parsed as unknown[];
  if (
    typeof milliseconds !== "number" ||
    !Number.isSafeInteger(milliseconds) ||
    typeof tenantId !== "string" ||
    typeof executionId !== "string"
  )
    return refused();
  return { startedMilliseconds: milliseconds, tenantId, executionId };
}

/** How many records a page holds when the search names no limit. */
export const DEFAULT_HISTORY_LIMIT = 100;

/** The limit of a search: a positive whole number, or a `RangeError`. */
export function historyLimitOf(search: PageQuery): number {
  const { limit = DEFAULT_HISTORY_LIMIT } = search;
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError("a page's limit is a positive whole number");
  return limit;
}

/** UTF-8 byte order: what a store's binary collation gives. */
const byBytes = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left), Buffer.from(right));

/** The order of the history: oldest start first, then tenant, then execution id. */
export const comparePositions = (left: HistoryPosition, right: HistoryPosition): number =>
  left.startedMilliseconds - right.startedMilliseconds ||
  byBytes(left.tenantId, right.tenantId) ||
  byBytes(left.executionId, right.executionId);

/** The position of a kept record. */
export const positionOfRecord = (
  record: Pick<ExecutionHistoryRecord, "startedAt" | "tenantId" | "executionId">,
): HistoryPosition => ({
  startedMilliseconds: startedMillisecondsOf(record.startedAt),
  tenantId: record.tenantId,
  executionId: record.executionId,
});

/** Whether `wanted` (when asked) is what a list's emptiness says. */
const isPresence = (wanted: boolean | undefined, list: readonly unknown[]): boolean =>
  wanted === undefined || list.length > 0 === wanted;

/** Whether a record has the workflow, route and status a search names (each when named). */
function isOfKind(record: ExecutionHistoryRecord, search: ExecutionHistorySearch): boolean {
  return (
    (search.workflow === undefined || record.workflow.name === search.workflow) &&
    (search.routeSignature === undefined ||
      routeSignatureOf(record.path) === search.routeSignature) &&
    (search.status === undefined || search.status.includes(record.status))
  );
}

/** Whether a record is one the search reads (every filter but the cursor). */
export function matchesSearch(
  record: ExecutionHistoryRecord,
  search: ExecutionHistorySearch,
): boolean {
  const at = startedMillisecondsOf(record.startedAt);
  return (
    at >= search.from.getTime() &&
    at < search.to.getTime() &&
    (search.tenantId === undefined || record.tenantId === search.tenantId) &&
    isOfKind(record, search) &&
    isPresence(search.hasFeedback, record.feedback) &&
    isPresence(search.hasAnomaly, record.anomalies)
  );
}

/** The page of `found` (already filtered, any order) the search's cursor and limit name. */
export function pageOfSearch(
  found: readonly ExecutionHistoryRecord[],
  search: ExecutionHistorySearch,
): Page<ExecutionHistoryRecord> {
  const limit = historyLimitOf(search);
  const after = search.cursor === undefined ? undefined : historyPositionOf(search.cursor);
  const ordered = found
    .map((record) => ({ record, position: positionOfRecord(record) }))
    .sort((left, right) => comparePositions(left.position, right.position))
    .filter((one) => after === undefined || comparePositions(one.position, after) > 0);
  const page = ordered.slice(0, limit);
  const last = page.at(-1);
  return ordered.length > limit && last !== undefined
    ? { items: page.map((one) => one.record), nextCursor: historyCursorOf(last.position) }
    : { items: page.map((one) => one.record) };
}
