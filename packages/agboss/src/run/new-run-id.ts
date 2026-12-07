import { unkeptExecutionIds, type ExecutionIds } from "../infrastructure/clock.js";
import type { TreeKeys } from "../infrastructure/execution-erasure.js";

/** A new run's id, kept with the keys an erasure finds its tree by (#1471). */
export const newRunId = (
  deps: { readonly executionIds?: ExecutionIds | undefined },
  tenantId: string,
  keys: TreeKeys,
): Promise<string> => (deps.executionIds ?? unkeptExecutionIds).newExecutionId(tenantId, keys);
