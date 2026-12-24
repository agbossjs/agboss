import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { assertReadable, recordedRewrite } from "./sqlite-actor-anonymise.js";
import { ENDED_ACTOR_JOBS } from "./sqlite-erasure-actors.js";
import { oweRewrite } from "./sqlite-rewrite.js";
import {
  ErasureKind,
  ErasureStatus,
  lookupHashesOfOpen,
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
  sealed_actor_id: z.string().nullable(),
  status: z.enum(ErasureStatus),
  options: z.string(),
  state: z.string(),
  created_at: z.number(),
  epoch: z.number(),
  lease_until: z.number(),
});

/** The key a job's kind names its selector by: a job row without it is corrupt, never a selector of an empty key. */
function keyOfRow(value: string | null): string {
  if (value === null) throw new Error("an erasure job row lacks the key its kind names");
  return value;
}

function selectorOf(row: z.infer<typeof JobRow>): ErasureSelector {
  const tenantId = row.tenant_id;
  if (row.kind === ErasureKind.Owner)
    return { kind: row.kind, tenantId, ownerId: keyOfRow(row.owner_id) };
  if (row.kind === ErasureKind.Thread)
    return { kind: row.kind, tenantId, threadId: keyOfRow(row.thread_id) };
  if (row.kind === ErasureKind.Actor)
    return { kind: row.kind, tenantId, lookupHash: keyOfRow(row.actor_hash) };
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
    ...(row.sealed_actor_id === null ? {} : { sealedActorId: row.sealed_actor_id }),
  };
};

/** The unfinished job of the request's selector (an actor's: under any of its lookup hashes, the key may have rotated). */
function unfinishedOf(database: DatabaseSync, request: ErasureOpen): ErasureJob | undefined {
  const { selector } = request;
  const unfinished = "status NOT IN ('completed', 'cancelled')";
  const hashes = request.actor === undefined ? undefined : lookupHashesOfOpen(request.actor);
  const existing =
    hashes !== undefined
      ? database
          .prepare(
            `SELECT * FROM agboss_erasure_jobs WHERE tenant_id = ? AND kind = 'actor' AND ${unfinished}
             AND actor_hash IN (${hashes.map(() => "?").join(", ")})`,
          )
          .get(selector.tenantId, ...hashes)
      : database
          .prepare(`SELECT * FROM agboss_erasure_jobs WHERE selector_key = ? AND ${unfinished}`)
          .get(selectorKeyOf(selector));
  return existing === undefined ? undefined : jobOf(existing);
}

/** The keys a job names its selector by: a column each, `null` where the selector has none. */
const keysOf = (selector: ErasureSelector) => ({
  owner: selector.kind === ErasureKind.Owner ? selector.ownerId : null,
  thread: selector.kind === ErasureKind.Thread ? selector.threadId : null,
  actor: selector.kind === ErasureKind.Actor ? selector.lookupHash : null,
});

/** The block an unfinished scope holds: its row; an actor request has none. */
function blockedFor(database: DatabaseSync, request: ErasureOpen): void {
  const { selector } = request;
  if (selector.kind === ErasureKind.Actor) return;
  const { owner, thread } = keysOf(selector);
  database
    .prepare(
      `INSERT INTO agboss_erasure_blocks (job_id, tenant_id, kind, owner_id, thread_id)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(request.jobId, selector.tenantId, selector.kind, owner ?? "", thread ?? "");
}

/**
 * Opens the request: its job and, for a scope, its block — or the unfinished job of the same selector. An actor
 * request writes its rewrite (what the write guard replaces the actor with) and the sealed actor id in the same
 * transaction, and starts in phase 2: it blocks nothing and drains nothing.
 */
export function openedErasure(
  database: DatabaseSync,
  request: ErasureOpen,
  now: number,
): ErasureJob {
  const { selector } = request;
  // a tenant's erasure ends the actor requests of the tenant in the same transaction: their rewrites go with the tenant,
  // and a job left behind would keep the actor's sealed id for ever
  if (selector.kind === ErasureKind.Tenant && unfinishedOf(database, request) === undefined)
    database.prepare(`${ENDED_ACTOR_JOBS} AND tenant_id = ?`).run(selector.tenantId);
  // a tenant that has a rewrite this instance's keys cannot read refuses a new actor request (fail closed)
  if (request.actor !== undefined)
    assertReadable(database, selector.tenantId, request.actor.rewrites[0].keyChecks);
  const found = unfinishedOf(database, request);
  if (found !== undefined) return found;
  const { owner, thread, actor } = keysOf(selector);
  const status =
    selector.kind === ErasureKind.Actor ? ErasureStatus.Erasing : ErasureStatus.Blocked;
  database
    .prepare(
      `INSERT INTO agboss_erasure_jobs (job_id, tenant_id, kind, selector_key, owner_id, thread_id,
         actor_hash, sealed_actor_id, status, options, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`,
    )
    .run(
      ...[request.jobId, selector.tenantId, selector.kind, selectorKeyOf(selector)],
      ...[owner, thread, actor, request.actor?.sealedActorId ?? null],
      ...[status, request.options, now],
    );
  if (request.actor !== undefined)
    recordedRewrite(database, selector.tenantId, request.actor.rewrites);
  blockedFor(database, request);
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
      `UPDATE agboss_erasure_jobs SET status = 'completed', state = ?, lease_until = 0, sealed_actor_id = NULL
       WHERE job_id = ? AND epoch = ? AND status NOT IN ('completed', 'cancelled')`,
    )
    .run(report, job.jobId, job.epoch);
  if (Number(changes) !== 1) return false;
  database.prepare("DELETE FROM agboss_erasure_blocks WHERE job_id = ?").run(job.jobId);
  // the sealed actor id is wiped after the request's own rewrite, for a crash before this needs it: the next sweep rewrites once more
  if (job.selector.kind === ErasureKind.Actor) oweRewrite(database);
  return true;
}

/**
 * Calls a request off while it is in phase 1: one conditional `UPDATE … WHERE status = 'blocked'`, so of a cancel
 * and a runner that moves it to phase 2 exactly one wins; the block's row is deleted with it and the epoch raised.
 */
export function cancelledErasure(database: DatabaseSync, jobId: string): ErasureCancelOutcome {
  const { changes } = database
    .prepare(
      `UPDATE agboss_erasure_jobs SET status = 'cancelled', epoch = epoch + 1, lease_until = 0, sealed_actor_id = NULL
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
