import { givenUpRow, heldRow, type ScheduleRow } from "./schedule-row.js";
import type { ScheduleTables } from "./schedule-steps.js";
import type {
  GiveUpReservationOutcome,
  HoldReservationOutcome,
  ScheduleClaim,
} from "./schedule-store-types.js";

/** What the holder of a claim does with a reserved fire it does not finish (#1615), in the store's one atomic step. */

/** The claim's row while the claim holds it. */
export function heldBy(
  tables: Pick<ScheduleTables, "rowAt">,
  claim: ScheduleClaim,
): ScheduleRow | undefined {
  const row = tables.rowAt(claim);
  return row?.token === claim.token ? row : undefined;
}

/** `ScheduleRepository.giveUpReservation`. */
export function giveUpStep(tables: ScheduleTables, claim: ScheduleClaim): GiveUpReservationOutcome {
  const row = heldBy(tables, claim);
  if (row === undefined) return "claim-lost";
  const next = givenUpRow(row);
  if (next === undefined) return "nothing-reserved";
  tables.save(next);
  return "given-up";
}

/** `ScheduleRepository.holdReservation`. */
export function holdStep(tables: ScheduleTables, claim: ScheduleClaim): HoldReservationOutcome {
  const row = heldBy(tables, claim);
  if (row === undefined) return "claim-lost";
  const next = heldRow(row);
  if (next === undefined) return "nothing-to-hold";
  tables.save(next);
  return "held";
}
