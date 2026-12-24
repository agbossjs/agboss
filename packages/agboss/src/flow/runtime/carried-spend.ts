import { LimitError } from "../../core/error-families/limit-errors.js";
import { isPaidError } from "../../core/error-families/paid.js";
import { LedgerState } from "../../finops/ledger-mark.js";
import type { UsageRecord } from "../../finops/usage.js";
import { takeCarriedRecords } from "./carried-records.js";

/**
 * What a failure carries of the spend its execution's state does not hold (#899): a step's loop keeps what
 * it spent in a state of its own, which ends with the failure — so whoever records the failure (its step,
 * its child, its root) reads the spend from the error, and takes it off once a state holds it.
 *
 * A step's own error (`StepError`, `GuardrailError`, `PiiError`) shows it as its `usage` and `spend`. Any
 * other keeps it beside the object, as `carried-records.ts` does: a project's error has no such field, and
 * one `LimitError.Budget` stops every branch of a launch, each with a spend of its own.
 */
const beside = new WeakMap<object, readonly UsageRecord[]>();

/** The errors whose own `usage` a state holds already. */
const recorded = new WeakSet();

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

const ledgerIdOf = ({ ledger }: UsageRecord): string | undefined =>
  ledger?.state === LedgerState.Written ? ledger.ledgerId : undefined;

/** Whether two records are one call's: the same object, or read back from a store under one ledger id. */
const isSameCall = (one: UsageRecord, other: UsageRecord): boolean =>
  one === other || (ledgerIdOf(one) !== undefined && ledgerIdOf(one) === ledgerIdOf(other));

/** The records of `usage` that `held` has not: by the call, never by its amounts — two calls may cost the same. */
export const spendNotIn = (
  usage: readonly UsageRecord[],
  held: readonly UsageRecord[],
): readonly UsageRecord[] =>
  usage.filter((record) => !held.some((other) => isSameCall(record, other)));

/** Spend a failure carries that the execution's state does not hold yet. */
export function unrecordedSpendOf(error: unknown): readonly UsageRecord[] {
  if (!isObject(error)) return [];
  const own = isPaidError(error) && !recorded.has(error) ? error.usage : [];
  const kept = beside.get(error);
  return kept === undefined ? own : [...kept, ...own];
}

/** Makes `usage` all that `error` carries: a paid error's `usage`, so its `spend` too. */
export function replaceSpend(error: unknown, usage: readonly UsageRecord[]): void {
  if (!isObject(error)) return;
  beside.delete(error);
  recorded.delete(error);
  if (isPaidError(error))
    Object.defineProperty(error, "usage", { value: usage, enumerable: true, configurable: true });
  else beside.set(error, usage);
}

/** Adds what was spent before the failure to what it carries, before it; a call it carries already is not added. */
export function carrySpend(error: unknown, earlier: readonly UsageRecord[]): void {
  if (!isObject(error)) return;
  const added = spendNotIn(earlier, unrecordedSpendOf(error));
  if (added.length === 0) return;
  if (!isPaidError(error) || error instanceof LimitError || recorded.has(error)) {
    beside.set(error, [...added, ...(beside.get(error) ?? [])]);
    return;
  }
  const usage = [...added, ...error.usage];
  Object.defineProperty(error, "usage", { value: usage, enumerable: true, configurable: true });
}

/**
 * Called once a state holds what `error` carried — its spend, its visit's calls and step: the error may go on
 * (a launch fails with its branch's), and whoever records it next must not count them a second time. Its
 * `usage` and `spend` stay readable.
 */
export function markCarriedRecorded(error: unknown): void {
  takeCarriedRecords(error);
  if (!isObject(error)) return;
  beside.delete(error);
  if (isPaidError(error)) recorded.add(error);
}
