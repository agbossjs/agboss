import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  ErasureKind,
  ErasureStatus,
  selectorKeyOf,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
  type ErasureSelector,
} from "../execution-erasure.js";

/**
 * The erasure state of a SQLite file (#1471, ADR-0037): the jobs and blocks of
 * `agboss_erasure_jobs` / `agboss_erasure_blocks`, the claim's block check, the trees a scope reaches
 * and the irreversible `erased_at`. Every function runs inside the caller's `BEGIN IMMEDIATE`.
 */

const JobRow = z.object({
  job_id: z.string(),
  tenant_id: z.string(),
  kind: z.enum(ErasureKind),
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  actor_hash: z.string().nullable(),
  status: z.enum(ErasureStatus),
  options: z.string(),
  state: z.string(),
  created_at: z.number(),
  epoch: z.number(),
  lease_until: z.number(),
});

function selectorOf(row: z.infer<typeof JobRow>): ErasureSelector {
  const tenantId = row.tenant_id;
  if (row.kind === ErasureKind.Owner)
    return { kind: row.kind, tenantId, ownerId: row.owner_id ?? "" };
  if (row.kind === ErasureKind.Thread)
    return { kind: row.kind, tenantId, threadId: row.thread_id ?? "" };
  if (row.kind === ErasureKind.Actor)
    return { kind: row.kind, tenantId, lookupHash: row.actor_hash ?? "" };
  return { kind: ErasureKind.Tenant, tenantId };
}

const jobOf = (raw: unknown): ErasureJob => {
  const row = JobRow.parse(raw);
  return {
    jobId: row.job_id,
    selector: selectorOf(row),
    status: row.status,
    options: row.options,
    state: row.state,
    createdAt: row.created_at,
    epoch: row.epoch,
  };
};

/** Opens the request: its job and, for a scope, its block — or the unfinished job of the same selector. */
export function openedErasure(
  database: DatabaseSync,
  request: ErasureOpen,
  now: number,
): ErasureJob {
  const { selector } = request;
  const key = selectorKeyOf(selector);
  const existing = database
    .prepare(
      "SELECT * FROM agboss_erasure_jobs WHERE selector_key = ? AND status NOT IN ('completed', 'cancelled')",
    )
    .get(key);
  if (existing !== undefined) return jobOf(existing);
  const owner = selector.kind === ErasureKind.Owner ? selector.ownerId : null;
  const thread = selector.kind === ErasureKind.Thread ? selector.threadId : null;
  const actor = selector.kind === ErasureKind.Actor ? selector.lookupHash : null;
  database
    .prepare(
      `INSERT INTO agboss_erasure_jobs (job_id, tenant_id, kind, selector_key, owner_id, thread_id,
         actor_hash, status, options, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`,
    )
    .run(
      ...[request.jobId, selector.tenantId, selector.kind, key, owner, thread, actor],
      ...[ErasureStatus.Blocked, request.options, now],
    );
  if (selector.kind !== ErasureKind.Actor)
    database
      .prepare(
        `INSERT INTO agboss_erasure_blocks (job_id, tenant_id, kind, owner_id, thread_id)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(request.jobId, selector.tenantId, selector.kind, owner ?? "", thread ?? "");
  return jobOf(
    database.prepare("SELECT * FROM agboss_erasure_jobs WHERE job_id = ?").get(request.jobId),
  );
}

export function erasureJobById(database: DatabaseSync, jobId: string): ErasureJob | undefined {
  const row = database.prepare("SELECT * FROM agboss_erasure_jobs WHERE job_id = ?").get(jobId);
  return row === undefined ? undefined : jobOf(row);
}

export function unfinishedJobs(database: DatabaseSync, limit: number): readonly ErasureJob[] {
  return database
    .prepare(
      "SELECT * FROM agboss_erasure_jobs WHERE status NOT IN ('completed', 'cancelled') ORDER BY created_at, job_id LIMIT ?",
    )
    .all(limit)
    .map(jobOf);
}

/** Takes the runner's lease: the epoch rises when the previous lease is over. */
export function claimedJob(
  database: DatabaseSync,
  jobId: string,
  until: { readonly now: number; readonly duration: number },
): ErasureJob | undefined {
  const { changes } = database
    .prepare(
      `UPDATE agboss_erasure_jobs SET epoch = epoch + 1, lease_until = ?
       WHERE job_id = ? AND status NOT IN ('completed', 'cancelled') AND lease_until <= ?`,
    )
    .run(until.now + until.duration, jobId, until.now);
  return Number(changes) === 1 ? erasureJobById(database, jobId) : undefined;
}

/** Saves the runner's progress when its epoch is the job's and its lease live. */
export function savedJobState(
  database: DatabaseSync,
  job: ErasureJob,
  next: { readonly status: ErasureStatus; readonly state: string },
  until: { readonly now: number; readonly duration: number },
): boolean {
  const { changes } = database
    .prepare(
      `UPDATE agboss_erasure_jobs SET status = ?, state = ?, lease_until = ?
       WHERE job_id = ? AND epoch = ? AND status NOT IN ('completed', 'cancelled') AND lease_until > ?`,
    )
    .run(next.status, next.state, until.now + until.duration, job.jobId, job.epoch, until.now);
  return Number(changes) === 1;
}

/** Completes the job and releases its block, when the runner's epoch is current. */
export function finishedJob(database: DatabaseSync, job: ErasureJob, report: string): boolean {
  const { changes } = database
    .prepare(
      `UPDATE agboss_erasure_jobs SET status = 'completed', state = ?, lease_until = 0
       WHERE job_id = ? AND epoch = ? AND status NOT IN ('completed', 'cancelled')`,
    )
    .run(report, job.jobId, job.epoch);
  if (Number(changes) !== 1) return false;
  database.prepare("DELETE FROM agboss_erasure_blocks WHERE job_id = ?").run(job.jobId);
  return true;
}

/**
 * Calls a request off while it is in phase 1: one conditional `UPDATE … WHERE status = 'blocked'`, so of a cancel
 * and a runner that moves it to phase 2 exactly one wins; the block's row is deleted with it and the epoch raised.
 */
export function cancelledErasure(database: DatabaseSync, jobId: string): ErasureCancelOutcome {
  const { changes } = database
    .prepare(
      `UPDATE agboss_erasure_jobs SET status = 'cancelled', epoch = epoch + 1, lease_until = 0
       WHERE job_id = ? AND status = 'blocked'`,
    )
    .run(jobId);
  if (Number(changes) === 1)
    database.prepare("DELETE FROM agboss_erasure_blocks WHERE job_id = ?").run(jobId);
  const job = erasureJobById(database, jobId);
  if (job === undefined) return { kind: "unknown" };
  return job.status === ErasureStatus.Cancelled
    ? { kind: "cancelled", job }
    : { kind: "refused", status: job.status };
}
