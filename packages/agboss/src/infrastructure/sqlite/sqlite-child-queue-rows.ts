import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ChildPlacement } from "../../flow/child-placement.js";
import type { ChildClaimEligibility } from "../child-claim.js";
import type {
  ChildExecutionQueueCounts,
  QueuedChildExecution,
} from "../child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../execution-record.repository.js";

/** The rows of `child_execution_queue`, as `SqliteChildExecutionQueueRepository` reads them. */

const STATUSES = Object.values(ExecutionRecordStatus) as [
  ExecutionRecordStatus,
  ...ExecutionRecordStatus[],
];

const PLACEMENTS = Object.values(ChildPlacement) as [ChildPlacement, ...ChildPlacement[]];

const QueueRow = z.object({
  tenant_id: z.string(),
  execution_id: z.string(),
  root_execution_id: z.string(),
  parent_execution_id: z.string(),
  root_workflow: z.string(),
  workflow: z.string(),
  depth: z.number(),
  status: z.enum(STATUSES),
  run: z.string(),
  queued_at: z.number(),
  instance_id: z.string().nullable(),
  claimed_at: z.number().nullable(),
  ended_at: z.number().nullable(),
  failure: z.string().nullable(),
  placement: z.enum(PLACEMENTS).nullable(),
  exclude_instance_id: z.string().nullable(),
  build_id: z.string().nullable(),
  snapshot_hash: z.string().nullable(),
  build_sequence: z.number().nullable(),
  entry_key: z.string().nullable(),
  tenant_weight: z.number().nullable(),
  is_waiting: z.number().nullable(),
  waiting_token: z.number().nullable(),
  fair_charge: z.number().nullable(),
});

const dateOf = (millis: number | null): Date | undefined =>
  millis === null ? undefined : new Date(millis);

/** What the row keeps of the build that queued it (#1465). */
const buildOf = (parsed: z.infer<typeof QueueRow>) => ({
  buildId: parsed.build_id ?? undefined,
  snapshotHash: parsed.snapshot_hash ?? undefined,
  buildSequence: parsed.build_sequence ?? undefined,
  entryKey: parsed.entry_key ?? undefined,
});

/** What the row keeps for the fair claim (#1616). */
const shareOf = (parsed: z.infer<typeof QueueRow>) => ({
  tenantWeight: parsed.tenant_weight ?? undefined,
  isWaiting: parsed.is_waiting === 1 ? true : undefined,
  waitingToken: parsed.waiting_token ?? undefined,
  fairCharge: parsed.fair_charge ?? undefined,
});

/** A row as the contract gives it back. */
export function childOf(row: unknown): QueuedChildExecution {
  const parsed = QueueRow.parse(row);
  return {
    tenantId: parsed.tenant_id,
    executionId: parsed.execution_id,
    rootExecutionId: parsed.root_execution_id,
    parentExecutionId: parsed.parent_execution_id,
    rootWorkflow: parsed.root_workflow,
    workflow: parsed.workflow,
    depth: parsed.depth,
    status: parsed.status,
    run: parsed.run,
    queuedAt: new Date(parsed.queued_at),
    instanceId: parsed.instance_id ?? undefined,
    claimedAt: dateOf(parsed.claimed_at),
    endedAt: dateOf(parsed.ended_at),
    failure: parsed.failure ?? undefined,
    placement: parsed.placement ?? undefined,
    excludeInstanceId: parsed.exclude_instance_id ?? undefined,
    ...buildOf(parsed),
    ...shareOf(parsed),
  };
}

const DepthRow = z.object({
  queued: z.number(),
  running: z.number(),
  oldest: z.number().nullable(),
});

/** One aggregate over the claims index's `status` prefix: the queued and the running rows only. */
export function depthOf(database: DatabaseSync): ChildExecutionQueueCounts {
  const { Queued, Running } = ExecutionRecordStatus;
  const row = database
    .prepare(
      `SELECT COALESCE(SUM(status = ?), 0) AS queued, COALESCE(SUM(status = ?), 0) AS running,
              MIN(CASE WHEN status = ? THEN queued_at END) AS oldest
       FROM child_execution_queue WHERE status IN (?, ?)`,
    )
    .get(Queued, Running, Queued, Queued, Running);
  const { queued, running, oldest } = DepthRow.parse(row);
  return { queued, running, oldestQueuedAt: dateOf(oldest) };
}

/**
 * The condition and its parameters that keep a claim to what the claiming build may continue (#1465): a row with no
 * `snapshot_hash` as before, else its rank at most the claimer's and its `(snapshot_hash, entry_key)` among the pairs
 * given as one JSON array. No eligibility: no condition.
 */
export function eligibleSql(eligibility: ChildClaimEligibility | undefined): {
  readonly sql: string;
  readonly params: readonly (string | number)[];
} {
  if (eligibility === undefined) return { sql: "", params: [] };
  return {
    sql: ` AND (snapshot_hash IS NULL OR (COALESCE(build_sequence, 9223372036854775807) <= ?
      AND EXISTS (SELECT 1 FROM json_each(?) AS allowed
        WHERE json_extract(allowed.value, '$[0]') = snapshot_hash
          AND json_extract(allowed.value, '$[1]') IS entry_key)))`,
    params: [
      eligibility.buildSequence,
      JSON.stringify(eligibility.entries.map((entry) => [entry.snapshotHash, entry.entryKey])),
    ],
  };
}
