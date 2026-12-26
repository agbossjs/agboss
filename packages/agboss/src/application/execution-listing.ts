import type { ExecutionsQuery, AnyTenantApp } from "../app/types.js";
import type { Page } from "../app/page.js";
import type { ExecutionHistoryStatus } from "../infrastructure/execution-history.repository.js";
import { INSTANT_REASON, instantOf } from "../app/instant.js";
import { openedCursor, queryHashOf, sealedCursor } from "../app/query-cursor.js";
import { refuseUnknownFields } from "../app/query-fields.js";
import { invalidDto } from "../dto/errors.js";
import { tenantRead } from "../flow/context/context-values.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import type {
  ExecutionHistoryRecord,
  ExecutionHistoryRepository,
} from "../infrastructure/execution-history.repository.js";
import { withoutReports } from "../infrastructure/execution-history-owed.js";
import type { ExecutionHistorySearch } from "../infrastructure/execution-history-search.js";

/**
 * `app.getExecution` and `app.listExecutions` (#1324e): the root executions the application keeps
 * (`@Workflow({ historyTtl })`), read from the history store of the instance. The tenant is already
 * decided by the caller of these functions (named, or `"default"` for an application without a
 * `tenantContext`); a listing never reads another tenant's records unless `allTenants` was asked.
 */

/** The DTO a refused query names. */
const QUERY = "ExecutionsQuery";

/** The most records one page holds. */
export const MAX_LIMIT = 1000;

/** The fields of an `ExecutionsQuery`; any other is refused (#1307e, 21.3). */
const FIELDS: ReadonlySet<string> = new Set([
  "tenantId",
  "allTenants",
  "startedAfter",
  "startedBefore",
  "workflow",
  "status",
  "cursor",
  "limit",
]);

/** What the listing reads after the tenant is decided. */
export interface ExecutionListing {
  readonly tenantId?: string | undefined;
  readonly allTenants?: boolean | undefined;
}

const refused = (path: string, reason: string): never => {
  throw invalidDto({ dto: QUERY, issues: [{ path, reason }] });
};

/** A time bound: a valid `Date`, or an ISO 8601 text with its zone. */
function boundOf(path: string, value: Date | string | undefined, fallback: Date): Date {
  if (value === undefined) return fallback;
  return instantOf(value) ?? refused(path, INSTANT_REASON);
}

/** The records of a tenant's history: one by its id. */
export async function getExecutionIn(
  history: ExecutionHistoryRepository,
  executionId: string,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<ExecutionHistoryRecord | undefined> {
  const record = await tenantRead(tenantId, () =>
    history.findByTenantIdAndExecutionId(tenantId, executionId),
  );
  return record === undefined ? undefined : withoutReports(record);
}

/** The store's position inside the query's cursor, checked: a non-empty text of this very query. */
function positionOf({ cursor }: ExecutionsQuery, hash: string): string | undefined {
  if (cursor === undefined) return undefined;
  if (typeof cursor !== "string" || cursor === "")
    refused("cursor", "a cursor is the nextCursor of a page before: a non-empty text");
  const opened = openedCursor(cursor, hash);
  return opened.problem === undefined ? opened.storeCursor : refused("cursor", opened.problem);
}

/** The page window of a query, checked: its limit, cursor and time bounds. */
function windowOf(query: ExecutionsQuery, hash: string): ExecutionHistorySearch {
  const { limit } = query;
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT))
    refused("limit", `a page is a whole number of executions from 1 to ${String(MAX_LIMIT)}`);
  const cursor = positionOf(query, hash);
  return {
    from: boundOf("startedAfter", query.startedAfter, new Date(0)),
    to: boundOf("startedBefore", query.startedBefore, new Date("9999-12-31T23:59:59.999Z")),
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
  };
}

/** The filters of a query the store applies: its workflow and statuses (#1030). */
function filtersOf({
  workflow,
  status,
}: ExecutionsQuery): Pick<ExecutionHistorySearch, "workflow" | "status"> {
  return {
    ...(workflow === undefined ? {} : { workflow }),
    ...(status === undefined ? {} : { status: ([] as ExecutionHistoryStatus[]).concat(status) }),
  };
}

/** An instant of a query as the cursor's hash holds it: its ISO text, none when not given. */
const instantTextOf = (value: Date | string | undefined): string | null | undefined =>
  value === undefined ? null : instantOf(value)?.toISOString();

/** The hash a page's cursor is sealed with: the scope, the window and the filters of the query. */
const hashOf = (query: ExecutionsQuery, scope: string | null): string =>
  queryHashOf({
    scope,
    from: instantTextOf(query.startedAfter),
    to: instantTextOf(query.startedBefore),
    workflow: query.workflow ?? null,
    status: query.status === undefined ? null : ([] as unknown[]).concat(query.status),
  });

/** A page of the history (oldest start first), filtered by workflow and status in the store. */
export async function listExecutionsIn(
  history: ExecutionHistoryRepository,
  query: ExecutionsQuery,
): Promise<Page<ExecutionHistoryRecord>> {
  refuseUnknownFields(QUERY, query, FIELDS);
  const { allTenants, tenantId = DEFAULT_TENANT_ID } = query as ExecutionListing;
  const hash = hashOf(query, allTenants === true ? null : tenantId);
  const paging = windowOf(query, hash);
  const search: ExecutionHistorySearch = {
    ...paging,
    ...filtersOf(query),
    ...(allTenants === true ? {} : { tenantId }),
  };
  const read = async (): Promise<Page<ExecutionHistoryRecord>> =>
    allTenants === true ? history.query(search) : tenantRead(tenantId, () => history.query(search));
  const page = await read().catch((error: unknown) =>
    error instanceof RangeError
      ? refused("cursor", "a cursor is the nextCursor of a page before, as the store gave it")
      : Promise.reject(error as Error),
  );
  const items = page.items.map(withoutReports);
  return page.nextCursor === undefined
    ? { items }
    : { items, nextCursor: sealedCursor(page.nextCursor, hash) };
}

/** `app.getExecution` and `app.listExecutions` of an instance over its history store. */
export const executionReadsOf = (
  history: ExecutionHistoryRepository,
): Pick<AnyTenantApp, "getExecution" | "listExecutions"> => ({
  getExecution: async (executionId, options) =>
    getExecutionIn(history, executionId, options?.tenantId),
  listExecutions: async (query) => listExecutionsIn(history, query ?? {}),
});
