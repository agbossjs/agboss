import { assertPauseInstants } from "../pause-instants-valid.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  PauseResolution,
  PauseStatus,
  pauseKeyOf,
  pauseKeyOfColumns,
  type PauseRecord,
} from "../pause-record.js";
import { pauseRecordOfJson } from "../stored-pause.js";
import { parsedStoredJson, readStoredRow } from "../../core/stored-json.js";
import { guardedPause, pauseActorIds } from "../actor-pause.js";
import { PAUSES_ACTORS, actorsOf } from "../../core/actors/sqlite-actors.js";

/**
 * A pause row of `SqlitePausedExecutionRepository` read and written (#267 S35, S107): its columns
 * and the JSON it keeps, each validated on the way out; a row stored by an earlier version reads
 * with defaults (no copy number: the first copy; no resolution column: its status says).
 */

const PauseRow = z.object({
  tenant_id: z.string(),
  pause_id: z.string(),
  step_key: z.string(),
  root_execution_id: z.string(),
  status: z.enum(PauseStatus),
  is_sent: z.number(),
  pause: z.string(),
  answer: z.string().nullable(),
  resolution: z.enum(PauseResolution).nullable(),
  resolved_at: z.string().nullable(),
  expires_at: z.string().nullable(),
  remind_at: z.string().nullable(),
  next_poll_at: z.string().nullable(),
  poll_claimed_until: z.string().nullable(),
});

/** How a row was resolved: its column, else (a row stored before #267 S107) its status says. */
function resolutionOf(r: z.infer<typeof PauseRow>): { resolution?: PauseResolution } {
  if (r.resolution !== null) return { resolution: r.resolution };
  if (r.status === PauseStatus.Cancelled) return { resolution: PauseResolution.Cancelled };
  return r.answer === null ? {} : { resolution: PauseResolution.Replied };
}

/** The JSON a column keeps. */
const JsonObject = z.record(z.string(), z.unknown());

/**
 * A row as the record it keeps: its JSON with its columns laid over it, read as a store reads a
 * pause (`pauseRecordOfJson`: either shape of the names, its answer column checked inside; an
 * unreadable value names the pause and the field).
 */
export function toPauseRecord(row: unknown): PauseRecord {
  const r = readStoredRow({
    what: "pause",
    row,
    schema: PauseRow,
    ids: (columns) => ({ pause: pauseKeyOfColumns(columns) }),
  });
  return pauseRecordOfJson({
    ...parsedStoredJson({
      what: "pause",
      text: r.pause,
      ids: { pause: pauseKeyOf(r.tenant_id, r.pause_id) },
      schema: JsonObject,
    }),
    tenantId: r.tenant_id,
    pauseId: r.pause_id,
    stepKey: r.step_key,
    rootExecutionId: r.root_execution_id,
    status: r.status,
    isSent: r.is_sent === 1,
    ...(r.answer === null
      ? {}
      : {
          answer: parsedStoredJson({
            what: "pause answer",
            text: r.answer,
            ids: { pause: pauseKeyOf(r.tenant_id, r.pause_id) },
          }),
        }),
    ...resolutionOf(r),
    ...(r.resolved_at === null ? {} : { resolvedAt: r.resolved_at }),
    ...(r.expires_at === null ? {} : { expiresAt: r.expires_at }),
    ...(r.remind_at === null ? {} : { remindAt: r.remind_at }),
    ...(r.next_poll_at === null ? {} : { nextPollAt: r.next_poll_at }),
    ...(r.poll_claimed_until === null ? {} : { pollClaimedUntil: r.poll_claimed_until }),
  });
}

/** What a row keeps of a record as JSON. */
const storedOf = (pause: PauseRecord): string => {
  // an Invalid Date would be `null` in the JSON and unreadable after: refused before the write
  assertPauseInstants(pause);
  return JSON.stringify({
    threadId: pause.threadId,
    executionId: pause.executionId,
    workflow: pause.workflow,
    nodeId: pause.nodeId,
    visitNumber: pause.visitNumber,
    itemIndex: pause.itemIndex,
    copyNumber: pause.copyNumber,
    askedAt: pause.askedAt,
    firstAskedAt: pause.firstAskedAt,
    maxExpiresAt: pause.maxExpiresAt,
    escalationLimits: pause.escalationLimits,
    kind: pause.kind,
    step: pause.step,
    component: pause.component,
    toolLoopIteration: pause.toolLoopIteration,
    validationAttempts: pause.validationAttempts,
    target: pause.target,
    channel: pause.channel,
    branchKeys: pause.branchKeys,
    respondent: pause.respondent,
    input: pause.input,
    toolCall: pause.toolCall,
    trail: pause.trail,
    externalRef: pause.externalRef,
    expiryBound: pause.expiryBound,
    boundAt: pause.boundAt,
    shiftedHoldEpoch: pause.shiftedHoldEpoch,
    expiryProblem: pause.expiryProblem,
    closedFirst: pause.closedFirst,
    assignees: pause.assignees,
    assigneeGroups: pause.assigneeGroups,
    assigneeOrgId: pause.assigneeOrgId,
    reassignedTo: pause.reassignedTo,
    reassignedFrom: pause.reassignedFrom,
    traceparent: pause.traceparent,
    pollClaimToken: pause.pollClaimToken,
    pollAttempts: pause.pollAttempts,
    pollConsecutiveFailures: pause.pollConsecutiveFailures,
    lastPolledAt: pause.lastPolledAt,
    refusedCandidateIds: pause.refusedCandidateIds,
  });
};

/** A time as its column keeps it: its ISO text, or none. */
const isoOf = (at: Date | undefined): string | null => at?.toISOString() ?? null;

/** The columns an update of a pause sets, in the order of its statement. */
const updatedColumnsOf = (pause: PauseRecord): (string | number | null)[] => [
  ...[pause.status, pause.isSent ? 1 : 0, storedOf(pause)],
  ...[pause.answer === undefined ? null : JSON.stringify(pause.answer), pause.resolution ?? null],
  ...[isoOf(pause.resolvedAt), isoOf(pause.expiresAt), isoOf(pause.remindAt)],
  ...[isoOf(pause.nextPollAt), isoOf(pause.pollClaimedUntil)],
];

/** The statements of the pauses, on one connection's database. */
export class SqlitePauseRows {
  constructor(private readonly database: DatabaseSync) {}

  /**
   * `pause` as the actor write guard keeps it (#1471): an anonymised actor as its pseudonym. What a change returns to its
   * caller is this record, the row written, never the one it planned (#1520: a poll's answer naming an actor erased while
   * the poll ran reads back as the pseudonym, as the in-memory store's does).
   */
  guarded(pause: PauseRecord): PauseRecord {
    return guardedPause(actorsOf(this.database).guard, pause);
  }

  #indexed(pause: PauseRecord): void {
    actorsOf(this.database).index(
      PAUSES_ACTORS,
      pause.tenantId,
      [pause.pauseId],
      pauseActorIds(pause),
    );
  }

  /** The pause of the step key in the tenant's tree (#663: never another tree's). */
  findByStepKey({ tenantId, rootExecutionId, stepKey }: PauseRecord): PauseRecord | undefined {
    return this.findByTree(tenantId, rootExecutionId, stepKey);
  }

  /** The pause of the step key in the tenant's tree: the unique key, one indexed read. */
  findByTree(tenantId: string, rootExecutionId: string, stepKey: string): PauseRecord | undefined {
    const row = this.database
      .prepare(
        "SELECT * FROM pauses WHERE tenant_id = ? AND root_execution_id = ? AND step_key = ?",
      )
      .get(tenantId, rootExecutionId, stepKey);
    return row === undefined ? undefined : toPauseRecord(row);
  }

  insert(written: PauseRecord): void {
    const pause = this.guarded(written);
    this.database
      .prepare(
        "INSERT INTO pauses (tenant_id, pause_id, step_key, root_execution_id, status, is_sent, pause, expires_at, remind_at, target, next_poll_at, poll_claimed_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        pause.tenantId,
        pause.pauseId,
        pause.stepKey,
        pause.rootExecutionId,
        pause.status,
        pause.isSent ? 1 : 0,
        storedOf(pause),
        isoOf(pause.expiresAt),
        isoOf(pause.remindAt),
        pause.target,
        isoOf(pause.nextPollAt),
        isoOf(pause.pollClaimedUntil),
      );
    this.#indexed(pause);
  }

  findById(tenantId: string, pauseId: string): PauseRecord | undefined {
    const row = this.database
      .prepare("SELECT * FROM pauses WHERE tenant_id = ? AND pause_id = ?")
      .get(tenantId, pauseId);
    return row === undefined ? undefined : toPauseRecord(row);
  }

  findAllByRoot(tenantId: string, rootExecutionId: string): readonly PauseRecord[] {
    return this.database
      .prepare("SELECT * FROM pauses WHERE tenant_id = ? AND root_execution_id = ? ORDER BY seq")
      .all(tenantId, rootExecutionId)
      .map(toPauseRecord);
  }

  /**
   * Writes `changed` over the pause that is `was` (call inside a transaction: the row was read
   * first): its status, flag, answer, resolution, times and JSON — one conditional `UPDATE`, so a
   * row another writer changed is never overwritten. `false` when it is no longer `was`.
   */
  write(requested: PauseRecord, was: PauseStatus): boolean {
    const changed = this.guarded(requested);
    const { changes } = this.database
      .prepare(
        "UPDATE pauses SET status = ?, is_sent = ?, pause = ?, answer = ?, resolution = ?, resolved_at = ?, expires_at = ?, remind_at = ?, next_poll_at = ?, poll_claimed_until = ? WHERE tenant_id = ? AND pause_id = ? AND status = ?",
      )
      .run(...updatedColumnsOf(changed), changed.tenantId, changed.pauseId, was);
    if (changes > 0) this.#indexed(changed);
    return changes > 0;
  }
}
