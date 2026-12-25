import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { isGone } from "./sqlite-erasure-late.js";
import { givenBack } from "./sqlite-tenant-queue-state.js";
import type { OpenChild, OpenChildPage } from "../child-queue-results.js";
import type { QueuedChildExecution } from "../child-execution-queue.repository.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import { childOf } from "./sqlite-child-queue-rows.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";

const { Queued, Running } = ExecutionRecordStatus;

/** The claim that goes back in the queue. */
interface ClaimToRequeue {
  readonly tenantId: string;
  readonly executionId: string;
  readonly claimedAt: Date;
  readonly queuedAt: Date;
}

/**
 * One conditional update (#1892): only the row that is still this claim, of a tree that is not gone, and never an insert. Its
 * tenant gets back what the claim was charged (#1616); `waiting_token` stays, it refuses a former holder's late mark. Call it
 * in a transaction.
 */
export function requeuedClaimOf(database: DatabaseSync, claim: ClaimToRequeue): boolean {
  const { tenantId, executionId } = claim;
  const claimedAt = claim.claimedAt.getTime();
  const row = database
    .prepare(
      "SELECT root_execution_id, depth FROM child_execution_queue WHERE tenant_id = ? AND execution_id = ?",
    )
    .get(tenantId, executionId);
  if (row === undefined) return false;
  if (isGone(database, { tenantId, rootExecutionId: String(row.root_execution_id) })) return false;
  const level = { queue: "child", depth: Number(row.depth) } as const;
  givenBack(database, level, { tenantId, executionId, claimedAt });
  const { changes } = database
    .prepare(
      `UPDATE child_execution_queue
       SET status = ?, queued_at = ?, instance_id = NULL, claimed_at = NULL,
           is_waiting = NULL, fair_charge = NULL
       WHERE tenant_id = ? AND execution_id = ? AND status = ? AND claimed_at = ?`,
    )
    .run(Queued, claim.queuedAt.getTime(), tenantId, executionId, Running, claimedAt);
  return Number(changes) === 1;
}

const OpenRow = z.object({
  tenant_id: z.string(),
  execution_id: z.string(),
  root_execution_id: z.string(),
});

function openOf(row: unknown): OpenChild {
  const parsed = OpenRow.parse(row);
  return {
    tenantId: parsed.tenant_id,
    executionId: parsed.execution_id,
    rootExecutionId: parsed.root_execution_id,
  };
}

/** Every row of a tree's children, whatever their status (#1850). */
export const childrenOfTree = (
  database: DatabaseSync,
  { tenantId, rootExecutionId }: ExecutionTree,
): readonly QueuedChildExecution[] =>
  database
    .prepare("SELECT * FROM child_execution_queue WHERE tenant_id = ? AND root_execution_id = ?")
    .all(tenantId, rootExecutionId)
    .map((row) => childOf(row));

/** One page of the `Queued` and `Running` children, by their tenant and id. */
export function openPageOf(database: DatabaseSync, limit: number, after = ""): OpenChildPage {
  const rows = database
    .prepare(
      `SELECT tenant_id, execution_id, root_execution_id FROM child_execution_queue
       WHERE status IN (?, ?) AND (tenant_id || char(0) || execution_id) > ?
       ORDER BY tenant_id, execution_id LIMIT ?`,
    )
    .all(Queued, Running, after, limit + 1)
    .map(openOf);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > limit && last !== undefined
      ? { nextCursor: `${last.tenantId}\u0000${last.executionId}` }
      : {}),
  };
}
