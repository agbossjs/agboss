import { ExecutionError } from "../core/error-families/run-errors.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { ObservedExecution } from "./run-events.js";
import { rootRecordOf } from "./ended-tree.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { pausePointsOf } from "./resting-point.js";
import type { TreeMoverParts } from "./tree-move-types.js";

/** Gives the lease back and throws what stopped the move under it. */
export const givenBack =
  (lease: Pick<HeldExecutionLease, "release">) =>
  async (error: unknown): Promise<never> => {
    await lease.release();
    throw error;
  };

/**
 * Whether this build may take the answer it recorded, asked under the lease and written on the tree there (#1614): between the answer and
 * the lease another build may have moved the tree to where this one may not continue it. The answer stands, and the tree, its record
 * `running`, is left to an instance that may; the warning says so. Any other failure gives the lease back and is thrown.
 */
export async function isAdmitted(
  parts: Pick<TreeMoverParts, "deps" | "admissionOf">,
  state: ObservedExecution,
  lease: HeldExecutionLease,
  pauses?: readonly Pick<PauseRecord, "workflow" | "nodeId">[],
): Promise<boolean> {
  try {
    const record = await rootRecordOf(parts.deps, state);
    const root = { ...record, ...state };
    const [first, ...rest] = pausePointsOf(pauses);
    for (const point of rest) await parts.admissionOf(root, () => Promise.resolve(point)).check();
    const admission =
      first === undefined
        ? parts.admissionOf(root)
        : parts.admissionOf(root, () => Promise.resolve(first));
    await admission.under(lease);
    return true;
  } catch (error) {
    if (!(error instanceof ExecutionError.IncompatibleResume)) return givenBack(lease)(error);
    const subject = { executionId: state.runId, tenantId: state.tenantId };
    parts.deps.log.warn(
      "recovery.incompatible",
      `the answer of execution ${state.runId} is recorded, and left to an instance of a compatible version: ${error.message}`,
      subject,
    );
    return false;
  }
}
