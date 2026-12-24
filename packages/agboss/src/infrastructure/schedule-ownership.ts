import type { ScheduleBuild, ScheduleRecord } from "./schedule-store-types.js";
import type { ScheduleRow } from "./schedule-row.js";

/** Whose a schedule's row is (#1615): the highest build's, or the one's that takes it over after a rollback. */

/** Who declares, and what it knows. */
export interface Declarer {
  readonly application: string;
  readonly build: ScheduleBuild | undefined;
  /** The builds of a higher sequence without a live worker: their rows are the declarer's to take. */
  readonly rolledBack: readonly ScheduleBuild[];
  /** The store's time. */
  readonly now: Date;
}

const isSameBuild = (a: ScheduleBuild, b: ScheduleBuild): boolean =>
  a.buildId === b.buildId && a.buildSequence === b.buildSequence;

/** Whether the row's build stands above the declarer's: a higher sequence, or any where the declarer has none. */
const isAbove = (stored: ScheduleBuild, own: ScheduleBuild | undefined): boolean =>
  own === undefined || own.buildSequence < stored.buildSequence;

/** The build a row is taken over from; `undefined` when the declarer needs no takeover to write it. */
export const takenFrom = (
  { record }: ScheduleRow,
  { build }: Declarer,
): ScheduleBuild | undefined =>
  record.build !== undefined && isAbove(record.build, build) ? record.build : undefined;

/** Whether the declarer may write the row: its build's, a lower one's, or a rolled-back one's. */
export const mayWrite = (row: ScheduleRow, declarer: Declarer): boolean => {
  const from = takenFrom(row, declarer);
  return (
    from === undefined ||
    (declarer.build !== undefined && declarer.rolledBack.some((gone) => isSameBuild(gone, from)))
  );
};

/** Whose the row is from here on, and from whom it was taken: the note stays while the same build declares it again. */
export function ownership(
  row: ScheduleRow,
  declarer: Declarer,
): Pick<ScheduleRecord, "build" | "takeover"> {
  const { build, now: at } = declarer;
  const from = takenFrom(row, declarer);
  if (from !== undefined) return { build, takeover: { from, at } };
  const isOwn = row.record.build?.buildId === build?.buildId;
  return { build, takeover: isOwn ? row.record.takeover : undefined };
}
