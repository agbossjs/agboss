import type { OutboundCallRepository } from "../../infrastructure/outbound-call.repository.js";
import { canHoldEntries } from "../../flow/runtime/compensation/held-entries.js";
import type { ChildrenSettling } from "../../flow/runtime/remote/children-settling.js";
import { decodedRun, type ParentRecord } from "../../flow/runtime/remote/remote-child-run.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../../infrastructure/clock.js";
import type { ExecutionHistoryRepository } from "../../infrastructure/execution-history.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { Milliseconds } from "../../units/index.js";
import type { ExecutionLeases } from "../execution-leases.js";
import type { ChildTakeParts } from "./child-take.js";

/** Which children of a tree may still complete an effect (#1850): what `settled-children.ts` waits for or closes. */

/** What the wait for a tree's children works with. */
export interface SettlingParts extends ChildTakeParts {
  readonly leases: Pick<ExecutionLeases, "tryHold" | "pauseOf">;
  readonly clock: Clock;
  /** The outbound calls: which of the calls listed as unknown are so still (#1843); absent: all of them. */
  readonly calls?: Pick<OutboundCallRepository, "findByTenantIdAndIdempotencyKey"> | undefined;
  /** After how long a child still running is told, once (`compensationTimeout`). */
  readonly timeout: Milliseconds;
  /** Where the root's record says what is owed meanwhile; absent where the application keeps no history. */
  readonly history?: Pick<ExecutionHistoryRepository, "recordOwedEffects"> | undefined;
}

/** The key of a child closed without its worker: its row says `Running` until the row goes. */
export const closedKeyOf = (childExecutionId: string): string =>
  `@agboss/child-closed:${childExecutionId}`;

const isAhead = (row: QueuedChildExecution): boolean =>
  row.status === ExecutionRecordStatus.Queued || row.status === ExecutionRecordStatus.Running;

/** Whether the child is `executionId` or was launched below it; one whose run cannot be read may be. */
async function isUnder(
  parts: SettlingParts,
  row: QueuedChildExecution,
  executionId: string | undefined,
): Promise<boolean> {
  if (executionId === undefined || row.executionId === executionId) return true;
  const run = await decodedRun(parts.serde, row.run).catch(() => undefined);
  if (run === undefined) return true;
  let above: ParentRecord | undefined = run.parent;
  while (above !== undefined && above.executionId !== executionId) above = above.parent;
  return above !== undefined;
}

/**
 * Whether the settling is about the child: something it or a child of it did can be undone — or every child is meant
 * (`isEvery`) —, and it is below what was given up.
 */
async function isMeant(
  parts: SettlingParts,
  row: QueuedChildExecution,
  { childExecutionId, isEvery }: ChildrenSettling,
): Promise<boolean> {
  const deps = parts.registry.depsOf(row.workflow);
  if (isEvery !== true && deps !== undefined && !canHoldEntries(deps)) return false;
  return isUnder(parts, row, childExecutionId);
}

/** The tree's children that may still complete an effect. */
export async function aheadOf(
  parts: SettlingParts,
  call: ChildrenSettling,
  rows: readonly QueuedChildExecution[],
): Promise<readonly QueuedChildExecution[]> {
  const ahead: QueuedChildExecution[] = [];
  for (const row of rows.filter(isAhead)) {
    if (!(await isMeant(parts, row, call))) continue;
    // a queued one is withdrawn whatever was closed before: a worker that could not take it put it back
    const isClosed =
      row.status === ExecutionRecordStatus.Running &&
      (await parts.trees.findByIdInTree(call.tree, closedKeyOf(row.executionId))) !== undefined;
    if (!isClosed) ahead.push(row);
  }
  return ahead;
}

/**
 * The tree's children no worker runs any more: ended or resting at a pause. One that answered too: its flow may have taken the
 * failure of a step, or needed fewer branches, and gone on without what a lost worker of it had under way.
 */
export async function overOf(
  parts: SettlingParts,
  call: ChildrenSettling,
  rows: readonly QueuedChildExecution[],
): Promise<readonly QueuedChildExecution[]> {
  const over: QueuedChildExecution[] = [];
  for (const row of rows) if (!isAhead(row) && (await isMeant(parts, row, call))) over.push(row);
  return over;
}
