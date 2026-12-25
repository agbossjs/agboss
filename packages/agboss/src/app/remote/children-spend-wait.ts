import { CostSource, NO_PROVIDER, ZERO_USAGE, type UsageRecord } from "../../finops/usage.js";
import { canHoldEntries } from "../../flow/runtime/compensation/held-entries.js";
import type { ChildrenSettling } from "../../flow/runtime/remote/children-settling.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { waitOf, type Clock } from "../../infrastructure/clock.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../../infrastructure/execution-tree.repository.js";
import { usd, type Milliseconds } from "../../units/index.js";
import { CANCEL_REQUEST_KEY } from "../interrupt-requests.js";
import { EXECUTION_LEASE } from "../lease-fence.js";
import type { SettlingParts } from "./children-ahead.js";

/**
 * Bounded wait for non-undoable children on other instances when a tree unwinds (#1872 Option A):
 * one lease counted from the stored cancel mark; a sweep never waits; never a hold. A child still
 * at work after the bound gets one unknown-cost entry named `child-still-running:<workflow>`.
 */

/** Whether a child row can hold undoable entries; an unreadable workflow fails closed as undoable. */
export function isUndoableRow(
  parts: Pick<SettlingParts, "registry">,
  row: Pick<QueuedChildExecution, "workflow">,
): boolean {
  const deps = parts.registry.depsOf(row.workflow);
  return deps === undefined || canHoldEntries(deps);
}

/** One lease after the stored cancel mark's `requestedAt`, or after now when no valid mark exists. */
export async function cancelDeadlineOf(
  trees: Pick<ExecutionTreeRepository, "findByIdInTree"> | undefined,
  tree: ExecutionTree,
  clock: Clock,
): Promise<number> {
  const now = clock.now().getTime();
  const found = await trees?.findByIdInTree(tree, CANCEL_REQUEST_KEY).catch(() => undefined);
  const raw: unknown =
    typeof found === "object" && found !== null && "requestedAt" in found
      ? found.requestedAt
      : undefined;
  const parsed = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  return (Number.isFinite(parsed) ? parsed : now) + EXECUTION_LEASE;
}

/** The unknown-cost record for a non-undoable child still running past the cancel's wait bound. */
export function stillRunningRecordOf(
  row: Pick<QueuedChildExecution, "tenantId" | "executionId" | "workflow">,
  clock: Clock,
): UsageRecord {
  return {
    caller: `child-still-running:${row.workflow}`,
    model: "unknown",
    provider: NO_PROVIDER,
    ...ZERO_USAGE,
    costUsd: usd(0),
    costSource: CostSource.Unknown,
    ledgerKey: {
      id: `unknown:child-still-running:${row.tenantId}:${row.executionId}`,
      madeAt: clock.now(),
    },
  };
}

/** Logs each non-undoable child still running past the bound and emits its unknown-cost record. */
export function reportStillRunning(
  parts: Pick<SettlingParts, "clock" | "log">,
  call: ChildrenSettling,
  rows: readonly QueuedChildExecution[],
): void {
  const records = rows.map((row) => stillRunningRecordOf(row, parts.clock));
  for (const row of rows) {
    parts.log.warn(
      "compensation.child-still-running",
      `the cancel of execution ${call.tree.rootExecutionId} stopped waiting for child ${row.workflow} (${row.executionId}), still running on another instance: its spend is recorded as unknown`,
      { executionId: row.executionId, tenantId: row.tenantId },
    );
  }
  call.onStillRunning?.(records);
}

/** Decides what `untilSettled` does when only non-undoable children remain running. */
export function spendOnlyWaitOf(
  parts: SettlingParts,
  call: ChildrenSettling,
  running: readonly QueuedChildExecution[],
  recheckEvery: Milliseconds,
): "not-spend-only" | "done" | Milliseconds {
  if (call.spendDeadlineAt === undefined) return "not-spend-only";
  if (running.some((row) => isUndoableRow(parts, row))) return "not-spend-only";
  const left = call.spendDeadlineAt - parts.clock.now().getTime();
  if (call.isLook === true || left <= 0) {
    reportStillRunning(parts, call, running);
    return "done";
  }
  return waitOf(Math.min(recheckEvery, left));
}
