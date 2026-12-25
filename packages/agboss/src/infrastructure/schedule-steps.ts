import type {
  ClaimedSchedule,
  CommitEvaluationOutcome,
  DroppedSlot,
  PauseScheduleOutcome,
  FireToReserve,
  ReserveFireOutcome,
  ResumeScheduleOutcome,
  RunToName,
  ScheduleBuild,
  ScheduleClaim,
  ScheduleClaimOptions,
  ScheduleDeclareOutcome,
  ScheduleDefinition,
  ScheduleEvaluation,
  ScheduleKey,
  ScheduleNext,
} from "./schedule-store-types.js";
import { heldBy } from "./schedule-reservation-steps.js";
import { declaredRow, isLeftOpen, removedRow, type DeclaredRow } from "./schedule-declared-row.js";
import { takenFrom, type Declarer } from "./schedule-ownership.js";
import * as rowMoves from "./schedule-row.js";
import type { ScheduleRow } from "./schedule-row.js";

/**
 * The operations of the two built-in schedule stores (#1615), each run whole inside the store's one atomic step: the rows
 * are read, `schedule-row.ts` and `schedule-declared-row.ts` say what becomes of them, and they are written back.
 */

/** A slot that fired, as the ledger keeps it. */
export interface FiredSlot {
  readonly tenantId: string;
  readonly executionId: string;
}

/**
 * The rows of a store, as a step reads and writes them: those of the transaction the step runs in, already locked. A store
 * whose driver answers later reads them first and gives the step what it read; it writes what `save` and `saveFire` were given.
 */
export interface ScheduleTables {
  /** The application's rows, by name. */
  rowsOf(application: string): readonly ScheduleRow[];
  rowAt(key: ScheduleKey): ScheduleRow | undefined;
  /** Writes every field of the row, one without a value as none; the last one given for a row counts. */
  save(row: ScheduleRow): void;
  /** What the ledger says of a slot. */
  firedAt(key: ScheduleKey, slotAt: Date): FiredSlot | undefined;
  /** Writes a tenant's fire in the ledger; the first of a slot stays. */
  saveFire(
    key: ScheduleKey,
    tenantId: string,
    fired: NonNullable<ScheduleEvaluation["fired"]>,
  ): void;
  /** Whether the tenant was erased and not readmitted since. */
  isErasedTenant(tenantId: string): boolean;
  /** Whether the execution's tree was erased, by the fence the root queue asks. */
  isErasedTree(tenantId: string, executionId: string): boolean;
}

type Instants = Readonly<Record<string, Date | undefined>>;

const instantsOf = ({ nextFireAt, nextSlotAt, search }: ScheduleNext): Instants => ({
  nextFireAt,
  nextSlotAt,
  "search.slotAt": search?.slotAt,
  "search.until": search?.until,
});

/** Refuses an instant that is none: written, it would make the schedule due at no time, and no comparison would show it. */
function assertInstants(schedule: string, instants: Instants): void {
  for (const [name, at] of Object.entries(instants))
    if (at !== undefined && Number.isNaN(at.getTime()))
      throw new TypeError(`schedule ${schedule}: ${name} is an invalid Date, nothing was written`);
}

/** One declared schedule; whether it was refused, for its tenant was erased: what is there of another tenant's is stopped. */
function declaredOne(
  tables: ScheduleTables,
  declarer: Declarer,
  stored: ScheduleRow | undefined,
  definition: ScheduleDefinition,
): { readonly next: DeclaredRow | undefined; readonly isRefused: boolean } {
  if (!tables.isErasedTenant(definition.tenantId))
    return { next: declaredRow(declarer, stored, definition), isRefused: false };
  const isLeft =
    stored !== undefined &&
    (stored.record.tenantId !== definition.tenantId || isLeftOpen(stored, declarer));
  return { next: isLeft ? removedRow(stored, declarer) : undefined, isRefused: true };
}

/** `ScheduleRepository.declare`. */
export function declareStep(
  tables: ScheduleTables,
  declarer: Declarer,
  definitions: readonly ScheduleDefinition[],
): ScheduleDeclareOutcome {
  for (const definition of definitions) assertInstants(definition.schedule, instantsOf(definition));
  const takenOver: { schedule: string; from: ScheduleBuild }[] = [];
  const refused: string[] = [];
  const dropped: DroppedSlot[] = [];
  const stored = new Map(
    tables.rowsOf(declarer.application).map((row) => [row.record.schedule, row]),
  );
  const write = (row: ScheduleRow | undefined, next: DeclaredRow | undefined): void => {
    if (next === undefined) return;
    tables.save(next.row);
    dropped.push(...next.dropped);
    const from = row === undefined ? undefined : takenFrom(row, declarer);
    if (from !== undefined) takenOver.push({ schedule: next.row.record.schedule, from });
  };
  for (const definition of definitions) {
    const row = stored.get(definition.schedule);
    stored.delete(definition.schedule);
    const { next, isRefused } = declaredOne(tables, declarer, row, definition);
    if (isRefused) refused.push(definition.schedule);
    write(row, next);
  }
  for (const row of stored.values()) write(row, removedRow(row, declarer));
  return { takenOver, refused, dropped };
}

/** `ScheduleRepository.claimDue`, at the store's `now`. */
export const claimStep = (
  tables: ScheduleTables,
  application: string,
  options: ScheduleClaimOptions,
  now: Date,
): readonly ClaimedSchedule[] =>
  tables
    .rowsOf(application)
    .filter((row) => rowMoves.isClaimable(row, options, now))
    .sort(rowMoves.byDueTime(now))
    .slice(0, options.limit)
    .map((row) => {
      const claimed = rowMoves.claimedRow(row, options, now);
      tables.save(claimed);
      const { schedule } = row.record;
      const claim = { application, schedule, token: claimed.token };
      const claimedUntil = new Date(now.getTime() + options.holdFor(schedule));
      return { record: row.record, claim, claimedAt: now, claimedUntil };
    });

/** `ScheduleRepository.reserveFire`. */
export function reserveStep(
  tables: ScheduleTables,
  claim: ScheduleClaim,
  fire: FireToReserve,
): ReserveFireOutcome {
  assertInstants(claim.schedule, { "fire.slotAt": fire.slotAt, ...instantsOf(fire.next ?? {}) });
  const row = heldBy(tables, claim);
  if (row === undefined) return { kind: "claim-lost" };
  const fired = tables.firedAt(claim, fire.slotAt);
  if (fired !== undefined) {
    const isOwn = fired.tenantId === row.record.tenantId;
    return { kind: "already-fired", executionId: isOwn ? fired.executionId : undefined };
  }
  const reserved = rowMoves.openReservation(row, fire);
  if (reserved !== undefined) return { kind: "reservation-open", reserved };
  const next = rowMoves.reservedRow(row, fire);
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
  const { lastSlotAt, passedSlotAt, bufferedSlotAt, fired } = evaluation;
  assertInstants(claim.schedule, {
    ...{ ...instantsOf(evaluation), lastSlotAt, passedSlotAt, bufferedSlotAt },
    ...{ "fired.slotAt": fired?.slotAt, "fired.firedAt": fired?.firedAt },
  });
  const row = heldBy(tables, claim);
  if (row === undefined) return "claim-lost";
  if (!rowMoves.settlesReservation(row, evaluation)) return "reservation-open";
  if (fired !== undefined) {
    const tenantId = rowMoves.tenantOfFire(row, fired);
    // erased since its enqueue: the ledger names nothing of it, and `lastSlotAt` alone keeps the slot from firing again
    if (!tables.isErasedTree(tenantId, fired.executionId)) tables.saveFire(claim, tenantId, fired);
  }
  tables.save(rowMoves.evaluatedRow(row, evaluation));
  return "committed";
}

const rowOfExpected = (
  tables: ScheduleTables,
  key: ScheduleKey,
  expectedTenantId?: string,
): ScheduleRow | undefined => {
  const row = tables.rowAt(key);
  return row === undefined ||
    (expectedTenantId !== undefined && row.record.tenantId !== expectedTenantId)
    ? undefined
    : row;
};

/** `ScheduleRepository.pause`. */
export function pauseStep(
  tables: ScheduleTables,
  key: ScheduleKey,
  reason: string | undefined,
  expectedTenantId?: string,
): PauseScheduleOutcome {
  const row = rowOfExpected(tables, key, expectedTenantId);
  if (row === undefined) return "unknown";
  if (row.record.erasedAt !== undefined) return "erased";
  tables.save(rowMoves.pausedRow(row, reason));
  return "updated";
}

/** `ScheduleRepository.nameActive`. */
export function nameActiveStep(tables: ScheduleTables, key: ScheduleKey, run: RunToName): boolean {
  const row = tables.rowAt(key);
  const next = row === undefined ? undefined : rowMoves.activeNamedRow(row, run);
  if (next === undefined) return false;
  tables.save(next);
  return true;
}

/** `ScheduleRepository.resume`, at the store's `now`. */
export function resumeStep(
  tables: ScheduleTables,
  key: ScheduleKey,
  catchesUp: boolean,
  now: Date,
  expectedTenantId?: string,
): ResumeScheduleOutcome {
  const row = rowOfExpected(tables, key, expectedTenantId);
  if (row === undefined) return "unknown";
  if (row.record.erasedAt !== undefined) return "erased";
  if (!row.record.isPaused) return "not-paused";
  tables.save(rowMoves.resumedRow(row, now, catchesUp));
  return "updated";
}
