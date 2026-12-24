import { isDeepStrictEqual } from "node:util";
import { ForkError } from "../core/error-families/fork-errors.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../infrastructure/execution-history-types.js";
import type { ForkExecutionRequest } from "./fork-types.js";

/** The record a fork starts from (#1621): of the caller's tenant, one of its id, and whole. */

/** A record as a file may hold it: any part of it can be missing. */
type HandedInRecord = { readonly [K in keyof ExecutionHistoryRecord]?: unknown };

/** A row that keeps no contexts — still running, compacted, unreadable: `rehydrate` refuses it before anything runs. */
const hasNoContexts = (record: HandedInRecord): boolean =>
  record.status === ExecutionHistoryStatus.Running ||
  record.payloadCompacted === true ||
  record.checkpointUnreadable === true;

const partOf = (value: unknown, field: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, field) : undefined;

const isObject = (value: unknown): boolean => typeof value === "object" && value !== null;

/** Whether both tenant fields of a record name `tenantId`: its own, and its contexts' (absent: the default tenant). */
function isOfTenant(record: HandedInRecord, tenantId: string): boolean {
  if (record.tenantId !== tenantId) return false;
  const tenant = partOf(record.contexts, "tenant");
  // one that is not whole is refused for that, once it is known to be the caller's own
  if (hasNoContexts(record) || !isObject(tenant)) return true;
  return (partOf(tenant, "tenantId") ?? DEFAULT_TENANT_ID) === tenantId;
}

const LISTS = ["steps", "scope", "outdatedValues", "compensations", "children"] as const;

/** The first part of a record a fork cannot do without that is not there. */
function missingPartOf(record: HandedInRecord): string | undefined {
  for (const field of ["application", "workflow", "start"] as const)
    if (typeof partOf(record[field], "name") !== "string") return field;
  if (hasNoContexts(record)) return undefined;
  const { contexts } = record;
  if (!isObject(partOf(contexts, "tenant")) || !isObject(partOf(contexts, "execution")))
    return "contexts";
  return LISTS.find((field) => !Array.isArray(record[field]));
}

/** What a source was found as. */
export interface FoundForkSource {
  readonly record: ExecutionHistoryRecord;
  readonly isExported: boolean;
}

/**
 * The record to fork from: an exported one the caller gives, else the history's. One that is not of the tenant the
 * call was allowed for is `fork.source-not-found`, as an unknown one is: a record is data the caller hands in, so what
 * it says of its tenant is never taken for a permission. A given one that is refused is not replaced by the history's;
 * two that differ are refused, for their order says nothing of which is true.
 */
export async function forkSourceOf(
  history: ExecutionHistoryRepository,
  { executionId, records }: ForkExecutionRequest,
  tenantId: string,
): Promise<FoundForkSource> {
  const given = records?.filter((one) => one.executionId === executionId) ?? [];
  const isExported = given.length > 0;
  const candidates = isExported
    ? given
    : [await history.findByTenantIdAndExecutionId(tenantId, executionId)];
  const own = candidates.flatMap((one) =>
    one !== undefined && isOfTenant(one, tenantId) ? [one] : [],
  );
  const [record] = own;
  if (record === undefined) throw new ForkError.SourceNotFound({ executionId });
  if (own.some((one) => !isDeepStrictEqual(one, record)))
    throw new ForkError.InvalidRecord({ executionId, problem: "ambiguous" });
  const problem = missingPartOf(record);
  if (problem !== undefined) throw new ForkError.InvalidRecord({ executionId, problem });
  return { record, isExported };
}
