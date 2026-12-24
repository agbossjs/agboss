import { invalidDto } from "../dto/errors.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import { checked, QUERY_DTO } from "./pause-listing-query.js";
import { openedCursor, queryHashOf, sealedCursor } from "./query-cursor.js";

/** The two paged reads of the paused-execution store: one tenant's pauses, or every tenant's. */
export type PausePages = Pick<
  PausedExecutionRepository,
  "findPageByTenantId" | "findPageOfAllTenants"
>;

/** One page of stored pauses, before anything is masked or left out. */
export interface PauseRecordPage {
  readonly pauses: readonly PauseRecord[];
  readonly nextCursor?: string;
  /** Whether the query asked for the ids of delegated pauses. */
  readonly includePauseIds: boolean;
}

/** The page of `pauses` a query selects, the query checked and its cursor bound to what it selects. */
export async function pausePageIn(pauses: PausePages, query: unknown): Promise<PauseRecordPage> {
  const { tenantId, filter, limit, cursor: given, includePauseIds } = checked(query);
  // the cursor is bound to what this query selects (L2): another tenant or filter refuses it
  const hash = queryHashOf({ tenantId, filter });
  const opened = given === undefined ? undefined : openedCursor(given, hash);
  if (opened?.problem !== undefined)
    throw invalidDto({ dto: QUERY_DTO, issues: [{ path: "cursor", reason: opened.problem }] });
  const cursor = opened?.storeCursor;
  const read =
    tenantId === undefined
      ? pauses.findPageOfAllTenants(filter, limit, cursor)
      : pauses.findPageByTenantId(tenantId, filter, limit, cursor);
  const page = await read.catch((error: unknown) => {
    // a position the store does not read as one of its own
    if (cursor === undefined || !(error instanceof TypeError || error instanceof RangeError))
      throw error;
    const reason = "a cursor is the nextCursor of a page before, as it was given";
    throw invalidDto({ dto: QUERY_DTO, issues: [{ path: "cursor", reason }], cause: error });
  });
  return {
    pauses: page.pauses,
    includePauseIds,
    ...(page.next === undefined ? {} : { nextCursor: sealedCursor(page.next, hash) }),
  };
}
