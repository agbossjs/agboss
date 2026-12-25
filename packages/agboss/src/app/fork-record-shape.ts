import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../infrastructure/execution-history-types.js";

/** Whether a record a fork is asked for (#1621) is of the caller's tenant, and whole: it may come from a file. */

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
export function isOfTenant(record: HandedInRecord, tenantId: string): boolean {
  if (record.tenantId !== tenantId) return false;
  const tenant = partOf(record.contexts, "tenant");
  // one that is not whole is refused for that, once it is known to be the caller's own
  if (hasNoContexts(record) || !isObject(tenant)) return true;
  return (partOf(tenant, "tenantId") ?? DEFAULT_TENANT_ID) === tenantId;
}

const LISTS = ["steps", "scope", "outdatedValues", "compensations", "children", "pauses"] as const;

/** The first part of a record a fork cannot do without that is not there. */
export function missingPartOf(record: HandedInRecord): string | undefined {
  for (const field of ["application", "workflow", "start"] as const)
    if (typeof partOf(record[field], "name") !== "string") return field;
  if (hasNoContexts(record)) return undefined;
  const { contexts } = record;
  if (!isObject(partOf(contexts, "tenant")) || !isObject(partOf(contexts, "execution")))
    return "contexts";
  return LISTS.find((field) => !Array.isArray(record[field]));
}
