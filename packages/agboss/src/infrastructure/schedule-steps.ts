import type {
  ClaimedSchedule,
  CommitEvaluationOutcome,
  PauseScheduleOutcome,
  ReservedFire,
  ReserveFireOutcome,
  ResumeScheduleOutcome,
  ScheduleBuild,
  ScheduleClaim,
  ScheduleClaimOptions,
  ScheduleDeclareOutcome,
  ScheduleDefinition,
  ScheduleEvaluation,
  ScheduleKey,
  ScheduleRecord,
  ScheduleResumption,
} from "./schedule-store-types.js";
import {
  byDueTime,
  claimedRow,
  declaredRow,
  evaluatedRow,
  isClaimable,
  openReservation,
  pausedRow,
  removedRow,
  reservedRow,
  resumedRow,
  settlesReservation,
  takenFrom,
  type Declarer,
  type ScheduleRow,
} from "./schedule-row.js";

/**
 * The operations of the two built-in schedule stores (#1615), each run whole inside the store's one atomic step: the rows
 * are read, `schedule-row.ts` says what becomes of them, and they are written back.
 */

/** The rows of a store, as a step reads and writes them. */
export interface ScheduleTables {
  /** The application's rows, by name. */
  rowsOf(application: string): readonly ScheduleRow[];
  rowAt(key: ScheduleKey): ScheduleRow | undefined;
  save(row: ScheduleRow): void;
  /** The execution the ledger names for a slot. */
  firedExecutionOf(key: ScheduleKey, slotAt: Date): string | undefined;
  /** Writes a fire in the ledger; the first of a slot stays. */
  saveFire(record: ScheduleRecord, fired: NonNullable<ScheduleEvaluation["fired"]>): void;
  /** Whether the tenant was erased and not readmitted since. */
  isErasedTenant(tenantId: string): boolean;
}

/** One declared schedule; whether it was refused, for its tenant was erased: what is there of another tenant's is stopped. */
function declaredOne(
  tables: ScheduleTables,
  declarer: Declarer,
  stored: ScheduleRow | undefined,
  definition: ScheduleDefinition,
): { readonly next: ScheduleRow | undefined; readonly isRefused: boolean } {
  if (!tables.isErasedTenant(definition.tenantId))
    return { next: declaredRow(declarer, stored, definition), isRefused: false };
  const isLeft = stored !== undefined && stored.record.tenantId !== definition.tenantId;
  return { next: isLeft ? removedRow(stored, declarer) : undefined, isRefused: true };
}

/** `ScheduleRepository.declare`. */
export function declareStep(
  tables: ScheduleTables,
  declarer: Declarer,
  definitions: readonly ScheduleDefinition[],
): ScheduleDeclareOutcome {
  const takenOver: { schedule: string; from: ScheduleBuild }[] = [];
  const refused: string[] = [];
  const stored = new Map(
    tables.rowsOf(declarer.application).map((row) => [row.record.schedule, row]),
  );
  const write = (row: ScheduleRow | undefined, next: ScheduleRow | undefined): void => {
    if (next === undefined) return;
    tables.save(next);
    const from = row === undefined ? undefined : takenFrom(row, declarer);
    if (from !== undefined) takenOver.push({ schedule: next.record.schedule, from });
  };
  for (const definition of definitions) {
    const row = stored.get(definition.schedule);
    stored.delete(definition.schedule);
    const { next, isRefused } = declaredOne(tables, declarer, row, definition);
    if (isRefused) refused.push(definition.schedule);
    write(row, next);
  }
  for (const row of stored.values()) write(row, removedRow(row, declarer));
  return { takenOver, refused };
}

/** `ScheduleRepository.claimDue`. */
export const claimStep = (
  tables: ScheduleTables,
  application: string,
  options: ScheduleClaimOptions,
): readonly ClaimedSchedule[] =>
  tables
    .rowsOf(application)
    .filter((row) => isClaimable(row, options))
    .sort(byDueTime)
    .slice(0, options.limit)
    .map((row) => {
      const claimed = claimedRow(row, options);
      tables.save(claimed);
      const { schedule } = row.record;
      return { record: row.record, claim: { application, schedule, token: claimed.token } };
    });

/** The claim's row while the claim holds it. */
function heldBy(tables: ScheduleTables, claim: ScheduleClaim): ScheduleRow | undefined {
  const row = tables.rowAt(claim);
  return row?.token === claim.token ? row : undefined;
}

/** `ScheduleRepository.reserveFire`. */
export function reserveStep(
  tables: ScheduleTables,
  claim: ScheduleClaim,
  fire: ReservedFire,
): ReserveFireOutcome {
  const row = heldBy(tables, claim);
  if (row === undefined) return { kind: "claim-lost" };
  const executionId = tables.firedExecutionOf(claim, fire.slotAt);
  if (executionId !== undefined) return { kind: "already-fired", executionId };
  const reserved = openReservation(row, fire);
  if (reserved !== undefined) return { kind: "reservation-open", reserved };
  const next = reservedRow(row, fire);
  if (next === undefined) return { kind: "stopped" };
  tables.save(next);
  return { kind: "reserved" };
}

/** `ScheduleRepository.commitEvaluation`. */
export function commitStep(
  tables: ScheduleTables,
  claim: ScheduleClaim,
  evaluation: ScheduleEvaluation,
): CommitEvaluationOutcome {
  const row = heldBy(tables, claim);
  if (row === undefined) return "claim-lost";
  if (!settlesReservation(row, evaluation)) return "reservation-open";
  if (evaluation.fired !== undefined) tables.saveFire(row.record, evaluation.fired);
  tables.save(evaluatedRow(row, evaluation));
  return "committed";
}

/** `ScheduleRepository.pause`. */
export function pauseStep(
  tables: ScheduleTables,
  key: ScheduleKey,
  reason: string | undefined,
): PauseScheduleOutcome {
  const row = tables.rowAt(key);
  if (row === undefined) return "unknown";
  if (row.record.erasedAt !== undefined) return "erased";
  tables.save(pausedRow(row, reason));
  return "updated";
}

/** `ScheduleRepository.resume`. */
export function resumeStep(
  tables: ScheduleTables,
  key: ScheduleKey,
  resumption: ScheduleResumption,
): ResumeScheduleOutcome {
  const row = tables.rowAt(key);
  if (row === undefined) return "unknown";
  if (row.record.erasedAt !== undefined) return "erased";
  if (!row.record.isPaused) return "not-paused";
  tables.save(resumedRow(row, resumption));
  return "updated";
}
