import { invalidDto } from "../dto/errors.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import type { ForkExecutionRequest } from "./fork-types.js";
import type { ExecutionOptions } from "./types.js";

/** The contexts a fork runs with (#1621). */

/** The tenant and execution contexts a fork runs with. */
export type ForkContexts = Required<Pick<ExecutionOptions, "tenant" | "execution">> &
  ExecutionHistoryRecord["contexts"];

/** Refuses contexts that name another tenant than the call was allowed for. */
export function checkContexts({ tenant }: ForkExecutionRequest, tenantId: string): void {
  if (tenant?.tenantId === undefined || tenant.tenantId === tenantId) return;
  throw invalidDto({
    dto: "app.fork options",
    issues: [{ path: "tenant.tenantId", reason: "it is not the tenantId the fork is asked for" }],
  });
}

/**
 * The tenant and execution contexts of a fork. A live one, and one of a record nobody vouches for, has what the caller gives and
 * nothing else, as `execute` takes them: a record is data, and allows nothing — a dry run reads and spends for real too. Any
 * other dry run falls back to the record's for a value the caller leaves out, but never to its `weight`: that is a share of
 * the slots every tenant waits for.
 */
export function contextsOf(
  request: ForkExecutionRequest,
  {
    record,
    isVouched,
  }: { readonly record: Pick<ExecutionHistoryRecord, "contexts">; readonly isVouched: boolean },
  tenantId: string,
): ForkContexts {
  const { tenant, execution } = request;
  // last, so the run is never another tenant's than the one the call was allowed for
  if (request.dryRun === false || !isVouched)
    return { tenant: { ...tenant, tenantId }, execution: { ...execution } };
  const { contexts } = record;
  const kept = Object.fromEntries(
    Object.entries(contexts.tenant).filter(([field]) => field !== "weight"),
  );
  return {
    tenant: { ...kept, ...tenant, tenantId },
    execution: { ...contexts.execution, ...execution },
  };
}
