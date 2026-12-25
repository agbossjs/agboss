import { z } from "zod";
import { ExecutionRecordStatus } from "../execution-record.repository.js";
import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import type { RootClaimCodecs, RootClaimEligibility } from "../root-claim.js";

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
  source_execution_id: z.string().nullable(),
  erased: z.number(),
  payload_codec: z.string().nullable().optional(),
  is_waiting: z.number().nullable(),
  waiting_token: z.number().nullable(),
  fair_charge: z.number().nullable(),
});

export const dateOf = (millis: number | null): Date | undefined =>
  millis === null ? undefined : new Date(millis);

/** A column's `NULL` as an absent field. */
const unnull = <T>(value: T | null): T | undefined => value ?? undefined;

/** An absent field as a column's `NULL`. */
const orNull = <T>(value: T | undefined): T | null => value ?? null;

/** The business key's expiry: absent without a key, `null` for a key that never expires. */
const expiryOf = (parsed: z.infer<typeof RootRow>): Date | null | undefined =>
  parsed.idempotency_key_digest === null
    ? undefined
    : (dateOf(parsed.idempotency_expires_at) ?? null);

/** A row's `is_shadow_dry_run` column as the flag it holds. */
const shadowFlagOf = (column: number | null): boolean | undefined =>
  column === null ? undefined : column === 1;

/** The `is_shadow_dry_run` column of a flag: none when the root has none. */
const shadowColumnOf = (flag: boolean | undefined): number | null =>
  flag === undefined ? null : flag ? 1 : 0;

/** A row as the contract gives it back. */
export function rootOf(row: unknown): QueuedRootExecution {
  const parsed = RootRow.parse(row);
  return {
    tenantId: parsed.tenant_id,
    executionId: parsed.execution_id,
    threadId: parsed.thread_id,
    ownerId: unnull(parsed.owner_id),
    workflow: parsed.workflow,
    start: parsed.start_name,
    status: parsed.status,
    payload: parsed.payload,
    payloadCodec: unnull(parsed.payload_codec),
    tenantWeight: parsed.tenant_weight,
    queuedAt: new Date(parsed.queued_at),
    instanceId: unnull(parsed.instance_id),
    claimedAt: dateOf(parsed.claimed_at),
    endedAt: dateOf(parsed.ended_at),
    buildId: unnull(parsed.build_id),
    snapshotHash: unnull(parsed.snapshot_hash),
    buildSequence: unnull(parsed.build_sequence),
    idempotencyKeyDigest: unnull(parsed.idempotency_key_digest),
    fingerprint: unnull(parsed.fingerprint),
    idempotencyExpiresAt: expiryOf(parsed),
    scheduleSlotKey: unnull(parsed.schedule_slot_key),
    targetBuildId: unnull(parsed.target_build_id),
    targetProfile: unnull(parsed.target_profile),
    experimentId: unnull(parsed.experiment_id),
    variantId: unnull(parsed.variant_id),
    isShadowDryRun: shadowFlagOf(parsed.is_shadow_dry_run),
    sourceExecutionId: unnull(parsed.source_execution_id),
    erased: parsed.erased === 1 ? true : undefined,
    isWaiting: parsed.is_waiting === 1 ? true : undefined,
    waitingToken: unnull(parsed.waiting_token),
    fairCharge: unnull(parsed.fair_charge),
  };
}

/** The columns an insert writes, in the order of `INSERT_SQL`. */
export function valuesOf(root: QueuedRootExecution): readonly (string | number | null)[] {
  return [
    root.tenantId,
    root.executionId,
    root.threadId,
    orNull(root.ownerId),
    root.workflow,
    root.start,
    root.payload,
    root.tenantWeight,
    root.queuedAt.getTime(),
    orNull(root.buildId),
    orNull(root.snapshotHash),
    orNull(root.buildSequence),
    orNull(root.idempotencyKeyDigest),
    orNull(root.fingerprint),
    orNull(root.idempotencyExpiresAt?.getTime()),
    orNull(root.scheduleSlotKey),
    orNull(root.targetBuildId),
    orNull(root.targetProfile),
    orNull(root.experimentId),
    orNull(root.variantId),
    shadowColumnOf(root.isShadowDryRun),
    orNull(root.sourceExecutionId),
    orNull(root.payloadCodec),
  ];
}

/** The insert of a `Queued` row: its columns are `valuesOf`'s, the status a constant. */
export const INSERT_SQL = `INSERT INTO root_execution_queue (tenant_id, execution_id, thread_id, owner_id, workflow,
  start_name, status, payload, tenant_weight, queued_at, build_id, snapshot_hash, build_sequence,
  idempotency_key_digest, fingerprint, idempotency_expires_at, schedule_slot_key, target_build_id, target_profile,
  experiment_id, variant_id, is_shadow_dry_run, source_execution_id, payload_codec) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const CountRow = z.object({
  queued: z.number(),
  running: z.number(),
  parked: z.number(),
  shadows: z.number(),
  oldest: z.number().nullable(),
});

/** The pairs a build can start, as the one JSON array the claim's condition reads. */
export const entriesJson = (eligibility: RootClaimEligibility): string =>
  JSON.stringify(eligibility.entries.map((entry) => [entry.snapshotHash, entry.entryKey]));

/** Whether a row's `(snapshot_hash, "${workflow}:${start_name}")` is among the pairs of `entriesJson`, bound once. */
export const IS_ENTRY_SQL = `EXISTS (SELECT 1 FROM json_each(?) AS allowed
        WHERE json_extract(allowed.value, '$[0]') = snapshot_hash
          AND json_extract(allowed.value, '$[1]') = workflow || ':' || start_name)`;

/**
 * The condition and its parameters that keep a claim to what the claiming build may start (#1465 R11, #1665): a row pinned
 * to a build (`target_build_id`) is its build's alone (a canary claim, `pinnedOnly`, takes nothing else), one of a profile the
 * claimer cannot build is left, and a row with no `snapshot_hash` is as before, else its pair is among the claimer's and — unless
 * it is pinned — its rank is at most the claimer's.
 */
export function eligibleRootSql(eligibility: RootClaimEligibility | undefined): {
  readonly sql: string;
  readonly params: readonly (string | number | null)[];
} {
  const pin =
    eligibility?.pinnedOnly === true
      ? ` AND target_build_id = ?`
      : ` AND (target_build_id IS NULL OR target_build_id = ?)`;
  if (eligibility === undefined) return { sql: ` AND target_build_id IS NULL`, params: [] };
  const { withoutProfiles = [] } = eligibility;
  return {
    sql: `${pin} AND (target_profile IS NULL
      OR NOT EXISTS (SELECT 1 FROM json_each(?) AS without WHERE without.value = target_profile))
      AND (snapshot_hash IS NULL OR (
        (target_build_id IS NOT NULL OR COALESCE(build_sequence, 9223372036854775807) <= ?) AND ${IS_ENTRY_SQL}))`,
    params: [
      eligibility.selfBuildId ?? null,
      JSON.stringify(withoutProfiles),
      eligibility.buildSequence,
      entriesJson(eligibility),
    ],
  };
}

/** The condition of a row (`alias`) whose payload codec the claimer cannot read and that was queued within the wait (#1689), and its parameters. */
export function unreadOnlySql(
  codecs: RootClaimCodecs,
  alias: string,
): { readonly sql: string; readonly params: readonly (string | number)[] } {
  return {
    sql: `(${alias}.payload_codec IS NOT NULL AND ${alias}.queued_at >= ?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) AS known WHERE known.value = ${alias}.payload_codec))`,
    params: [codecs.giveUpBefore.getTime(), JSON.stringify(codecs.known)],
  };
}

/**
 * The condition and its parameters of the rows a claim with `codecs` passes over (#1689): an unread `Queued` row (`alias`), and
 * every later `Queued` row of its thread (after it by `queued_at`, then `execution_id`), which waits behind it.
 */
export function unreadRootSql(
  codecs: RootClaimCodecs,
  alias: string,
): { readonly sql: string; readonly params: readonly (string | number)[] } {
  const own = unreadOnlySql(codecs, alias);
  const head = unreadOnlySql(codecs, "head");
  return {
    sql: `(${own.sql} OR EXISTS (SELECT 1 FROM root_execution_queue head
      WHERE head.tenant_id = ${alias}.tenant_id AND head.thread_id = ${alias}.thread_id AND head.status = 'queued'
        AND head.erased = 0 AND ${head.sql}
        AND (head.queued_at < ${alias}.queued_at
          OR (head.queued_at = ${alias}.queued_at AND head.execution_id < ${alias}.execution_id))))`,
    params: [...own.params, ...head.params],
  };
}
