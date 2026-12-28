import { errorRecordOf } from "../../core/error-record.js";
import type { CompensationEntry } from "../../flow/compensation.js";
import type { ChildIdentityRecord } from "../../flow/runtime/child-records.js";
import {
  withUndoneMarks,
  type UnwindMarks,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import { HeldStepError } from "../../flow/runtime/hold-errors.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { classifyLateWriteError, LATE_WRITE_MAX_RETRIES } from "../../run/late-write-flush.js";
import type { AppDeps } from "../app-deps.js";
import { holdReasonOf } from "../hold-reason.js";
import { treeOf } from "../tree-ends.js";
import type { TreeState } from "../tree-move-types.js";
import { withoutFinish } from "./finish-reversed.js";

/**
 * Last look after a tree's undo loop ends (#1852, M3): retries transient checkpoint read errors,
 * then logs `execution.after-undo-look-failed` and throws a `CheckpointUnreadable` hold so the
 * tree stays held and is told instead of ending with unseen entries.
 */
export async function refreshedEntries(
  deps: AppDeps,
  state: TreeState,
  marks: UnwindMarks,
  readCheckpoint: () => Promise<{
    readonly entries: readonly CompensationEntry[];
    readonly namespaces: ReadonlyMap<string, string>;
    readonly children: ReadonlyMap<string, ChildIdentityRecord>;
  }>,
  namespaces: Map<string, string>,
  children: Map<string, ChildIdentityRecord>,
): Promise<readonly CompensationEntry[]> {
  for (let attempt = 1; attempt <= LATE_WRITE_MAX_RETRIES + 1; attempt += 1) {
    try {
      const latest = await readCheckpoint();
      for (const [id, ns] of latest.namespaces) namespaces.set(id, ns);
      for (const [id, child] of latest.children) children.set(id, child);
      return await withUndoneMarks(marks, await withoutFinish(deps, treeOf(state), latest.entries));
    } catch (error) {
      if (holdReasonOf(error) !== undefined) throw error;
      if (classifyLateWriteError(error) !== "transient" || attempt > LATE_WRITE_MAX_RETRIES) {
        deps.log.error(
          "execution.after-undo-look-failed",
          `last look after undo of execution ${state.runId} could not read checkpoint (${errorRecordOf(error).code}): keeping tree held`,
          { executionId: state.runId, tenantId: state.tenantId },
        );
        throw new HeldStepError(
          HoldReason.CheckpointUnreadable,
          `last look after undo of execution ${state.runId} could not read checkpoint: keeping tree held`,
        );
      }
      if (attempt === 1) await new Promise<void>(setImmediate);
    }
  }
  // Stryker disable next-line ArrayDeclaration: unreachable; the loop throws when attempt > LATE_WRITE_MAX_RETRIES
  return [];
}
