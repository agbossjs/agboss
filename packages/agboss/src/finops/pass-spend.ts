import { LedgerState } from "./ledger-mark.js";
import type { UsageRecord } from "./usage.js";

/** What names a call wherever its record is read: its entry in the ledger, else its key across passes; none for one of neither. */
const callIdOf = ({ ledger, ledgerKey }: UsageRecord): string | undefined =>
  ledger?.state === LedgerState.Written ? ledger.ledgerId : ledgerKey?.id;

/** Whose call a record is: read back from a store it is the same one under its id; a record with none is itself alone. */
const callOf = (record: UsageRecord): unknown => callIdOf(record) ?? record;

/** The records of `usage` that `held` has not: by the call, never by its amounts — two calls may cost the same. */
export const spendNotIn = (
  usage: readonly UsageRecord[],
  held: readonly UsageRecord[],
): readonly UsageRecord[] => {
  const calls = new Set(held.map(callOf));
  return usage.filter((record) => !calls.has(callOf(record)));
};

/**
 * `held` with `usage` after it, each call once: the first record of a call stays, in its place. What a pass left to the
 * next one may be in a child's checkpoint too, so one list may hold a call twice.
 */
export const joinedSpend = (
  held: readonly UsageRecord[],
  usage: readonly UsageRecord[],
): UsageRecord[] => {
  const calls = new Map<unknown, UsageRecord>();
  for (const record of [...held, ...usage]) {
    const call = callOf(record);
    if (!calls.has(call)) calls.set(call, record);
  }
  return [...calls.values()];
};

/**
 * All that one pass of an execution spent, from the moment it was made (#1872). A step stopped by a cancel hands its
 * spend to no state, and may still be at work when the execution's record is written: what the states do not hold is
 * read from here. The ledger has the same records, but not whose step each was.
 */
export class PassSpend {
  /** By the call: its id in the ledger, else the record itself. */
  readonly #made = new Map<unknown, UsageRecord>();

  /** Keeps `records` as made in this pass; the same call again, a copy of it too, is one. */
  keep(records: readonly UsageRecord[]): readonly UsageRecord[] {
    for (const record of records) this.#made.set(callOf(record), record);
    return records;
  }

  /** Keeps what another instance made for this pass, as far as the ledger names it: a state shows it by that name later. */
  takenIn(records: readonly UsageRecord[]): readonly UsageRecord[] {
    this.keep(records.filter((record) => callIdOf(record) !== undefined));
    return records;
  }

  /** `copy` stands for `record` from now on: a child's spend under its parent's step's name. */
  renamed(record: UsageRecord, copy: UsageRecord): UsageRecord {
    if (this.#made.delete(callOf(record))) this.keep([copy]);
    return copy;
  }

  /** What the pass spent that `held` has not. */
  notIn(held: readonly UsageRecord[]): readonly UsageRecord[] {
    return spendNotIn([...this.#made.values()], held);
  }
}
