import { z } from "zod";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import type { RootClaimEligibility } from "../root-claim.js";

/** The rows of `root_execution_queue`, as `SqliteRootExecutionQueueRepository` reads them (#1614). */

const STATUSES = Object.values(ExecutionRecordStatus) as [
  ExecutionRecordStatus,
  ...ExecutionRecordStatus[],
];

const RootRow = z.object({
  tenant_id: z.string(),
  execution_id: z.string(),
  thread_id: z.string(),
  owner_id: z.string().nullable(),
  workflow: z.string(),
  start_name: z.string(),
  status: z.enum(STATUSES),
  payload: z.string().nullable(),
  tenant_weight: z.number(),
  queued_at: z.number(),
  instance_id: z.string().nullable(),
  claimed_at: z.number().nullable(),
  ended_at: z.number().nullable(),
  build_id: z.string().nullable(),
  snapshot_hash: z.string().nullable(),
  build_sequence: z.number().nullable(),
  idempotency_key_digest: z.string().nullable(),
  fingerprint: z.string().nullable(),
  idempotency_expires_at: z.number().nullable(),
  schedule_slot_key: z.string().nullable(),
  target_build_id: z.string().nullable(),
  target_profile: z.string().nullable(),
  experiment_id: z.string().nullable(),
  variant_id: z.string().nullable(),
  is_shadow_dry_run: z.number().nullable(),
  erased: z.number(),
});

export const dateOf = (millis: number | null): Date | undefined =>
  millis === null ? undefined : new Date(millis);

/** A row as the contract gives it back. */
export function rootOf(row: unknown): QueuedRootExecution {
  const parsed = RootRow.parse(row);
  return {
    tenantId: parsed.tenant_id,
    executionId: parsed.execution_id,
    threadId: parsed.thread_id,
    ownerId: parsed.owner_id ?? undefined,
    workflow: parsed.workflow,
    start: parsed.start_name,
    status: parsed.status,
    payload: parsed.payload,
    tenantWeight: parsed.tenant_weight,
    queuedAt: new Date(parsed.queued_at),
    instanceId: parsed.instance_id ?? undefined,
    claimedAt: dateOf(parsed.claimed_at),
    endedAt: dateOf(parsed.ended_at),
    buildId: parsed.build_id ?? undefined,
    snapshotHash: parsed.snapshot_hash ?? undefined,
    buildSequence: parsed.build_sequence ?? undefined,
    idempotencyKeyDigest: parsed.idempotency_key_digest ?? undefined,
    fingerprint: parsed.fingerprint ?? undefined,
    idempotencyExpiresAt:
      parsed.idempotency_key_digest === null ? undefined : (dateOf(parsed.idempotency_expires_at) ?? null),
    scheduleSlotKey: parsed.schedule_slot_key ?? undefined,
    targetBuildId: parsed.target_build_id ?? undefined,
    targetProfile: parsed.target_profile ?? undefined,
    experimentId: parsed.experiment_id ?? undefined,
    variantId: parsed.variant_id ?? undefined,
    isShadowDryRun: parsed.is_shadow_dry_run === null ? undefined : parsed.is_shadow_dry_run === 1,
    erased: parsed.erased === 1 ? true : undefined,
  };
}

/** The columns an insert writes, in the order of `INSERT_SQL`. */
export function valuesOf(root: QueuedRootExecution): readonly (string | number | null)[] {
  return [
    root.tenantId,
    root.executionId,
    root.threadId,
    root.ownerId ?? null,
    root.workflow,
    root.start,
    root.payload,
    root.tenantWeight,
    root.queuedAt.getTime(),
    root.buildId ?? null,
    root.snapshotHash ?? null,
    root.buildSequence ?? null,
    root.idempotencyKeyDigest ?? null,
    root.fingerprint ?? null,
    root.idempotencyExpiresAt?.getTime() ?? null,
    root.scheduleSlotKey ?? null,
    root.targetBuildId ?? null,
    root.targetProfile ?? null,
    root.experimentId ?? null,
    root.variantId ?? null,
    root.isShadowDryRun === undefined ? null : Number(root.isShadowDryRun),
  ];
}

/** The insert of a `Queued` row: its columns are `valuesOf`'s, the status a constant. */
export const INSERT_SQL = `INSERT INTO root_execution_queue (tenant_id, execution_id, thread_id, owner_id, workflow,
  start_name, status, payload, tenant_weight, queued_at, build_id, snapshot_hash, build_sequence,
  idempotency_key_digest, fingerprint, idempotency_expires_at, schedule_slot_key, target_build_id, target_profile,
  experiment_id, variant_id, is_shadow_dry_run) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const CountRow = z.object({
  queued: z.number(),
  running: z.number(),
  oldest: z.number().nullable(),
});

/**
 * The condition and its parameters that keep a claim to what the claiming build may start (#1465 R11, #1665): a row pinned
 * to a build (`target_build_id`) is its build's alone, and a row with no `snapshot_hash` is as before, else its rank is at
 * most the claimer's and its `(snapshot_hash, "${workflow}:${start_name}")` is among the pairs given as one JSON array.
 */
export function eligibleRootSql(eligibility: RootClaimEligibility | undefined): {
  readonly sql: string;
  readonly params: readonly (string | number | null)[];
} {
  const pin = ` AND (target_build_id IS NULL OR target_build_id = ?)`;
  if (eligibility === undefined) return { sql: ` AND target_build_id IS NULL`, params: [] };
  return {
    sql: `${pin} AND (snapshot_hash IS NULL OR (COALESCE(build_sequence, 9223372036854775807) <= ?
      AND EXISTS (SELECT 1 FROM json_each(?) AS allowed
        WHERE json_extract(allowed.value, '$[0]') = snapshot_hash
          AND json_extract(allowed.value, '$[1]') = workflow || ':' || start_name)))`,
    params: [
      eligibility.selfBuildId ?? null,
      eligibility.buildSequence,
      JSON.stringify(eligibility.entries.map((entry) => [entry.snapshotHash, entry.entryKey])),
    ],
  };
}
