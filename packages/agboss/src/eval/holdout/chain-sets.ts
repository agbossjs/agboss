import { freshState, type Mutable, type Suites, type SuiteState } from "./chain-state.js";
import { parseHoldoutReference } from "./reference.js";
import type { CustodianPayload, SignedCase } from "./records.js";

/**
 * What the custodian's records may say of a set (#1468, decision 127) and what they leave: a `publish` of a new version (the old
 * stays in force until a pull request pins the new one), a `rotate` to fresh cases that settles what is owed, a `burn` that takes
 * exactly the opened case out and retires every set that held it. A rule is a plain sentence a finding repeats, never a value.
 */

/** What the replacements owed depend on: the suite's state so far. */
type OwedBase = Pick<SuiteState, "owed" | "sets" | "latestReference">;

const idsOf = (items: readonly SignedCase[]): Set<string> => new Set(items.map((one) => one.id));

/** The replacements owed after a custodian record: a burn owes one, a rotation settles what it adds, a publication changes nothing. */
export function owedAfter(
  kind: CustodianPayload["kind"],
  items: readonly SignedCase[],
  state: OwedBase,
): number {
  if (kind === "burn") return state.owed + 1;
  if (kind === "publish") return state.owed;
  // Stryker disable next-line ArrayDeclaration: equivalent: the newest reference is always among the sets in force
  const known = idsOf(state.sets.get(state.latestReference) ?? []);
  return Math.max(0, state.owed - items.filter((one) => !known.has(one.id)).length);
}

/** What is wrong with a record on its own: its reference, its cases and the references it retires. */
function shapeProblem(record: CustodianPayload): string | undefined {
  if (parseHoldoutReference(record.holdoutReference) === undefined)
    return "the reference is not a digest-pinned reference";
  const ids = record.items.map((one) => one.id);
  if (ids.length === 0 || new Set(ids).size !== ids.length || [...ids].sort().join() !== ids.join())
    return "the set is empty, or its cases are not unique and sorted";
  return new Set(record.retires).size === record.retires.length
    ? undefined
    : "a reference is retired twice";
}

/** What is wrong with the first record of a suite: it publishes a set, and owes and retires nothing. */
function firstProblem(record: CustodianPayload): string | undefined {
  return record.kind === "burn" || record.owed !== 0 || record.retires.length > 0
    ? "the first record of a suite is a publication of a set"
    : undefined;
}

/** What is wrong with a record against the sets the suite has had: a reference twice, a burned case back, a set retired that is none in force. */
function historyProblem(record: CustodianPayload, state: Mutable): string | undefined {
  if (state.everPublished.has(record.holdoutReference)) return "the reference was published before";
  if (record.items.some((one) => state.burned.includes(one.id)))
    return "a case that was burned is in the set again";
  return record.retires.every((one) => state.sets.has(one))
    ? undefined
    : "a reference retired is none in force";
}

/** What is wrong with a burn: it takes exactly the burned case out of the newest set and retires every set that held it. */
function burnProblem(record: CustodianPayload, state: Mutable): string | undefined {
  // Stryker disable next-line ArrayDeclaration: equivalent: the newest reference is always among the sets in force
  const before = idsOf(state.sets.get(state.latestReference) ?? []);
  const kept = idsOf(record.items);
  // Stryker disable next-line StringLiteral: equivalent: a burn record always names its case (the parser requires it)
  const burned = record.burnedId ?? "";
  if (
    !before.has(burned) ||
    kept.has(burned) ||
    kept.size !== before.size - 1 ||
    [...kept].some((id) => !before.has(id))
  )
    return "a burn takes exactly the burned case out of the newest set";
  const holders = [...state.sets]
    .filter(([, items]) => items.some((one) => one.id === burned))
    .map(([reference]) => reference);
  // every set that still holds the opened case is out of use: its content is no longer hidden
  return holders.length === record.retires.length &&
    holders.every((one) => record.retires.includes(one))
    ? undefined
    : "a burn retires every set that held the burned case and no other";
}

/** What is wrong with a custodian record against the suite's state so far; none when it may follow it. */
export function setProblem(
  record: CustodianPayload,
  state: Mutable | undefined,
): string | undefined {
  const own = shapeProblem(record);
  if (own !== undefined) return own;
  if (state === undefined) return firstProblem(record);
  const history = historyProblem(record, state);
  if (history !== undefined) return history;
  if (record.owed !== owedAfter(record.kind, record.items, state))
    return "the replacements owed are not the ones the record's kind leaves";
  return record.kind === "burn" ? burnProblem(record, state) : undefined;
}

/** Applies a custodian record to the suite's state. */
export function applyCustodian(
  record: CustodianPayload,
  state: Mutable | undefined,
  suites: Suites,
): void {
  const next = state ?? freshState(record.timestamp);
  for (const one of record.retires) next.sets.delete(one);
  next.sets.set(record.holdoutReference, record.items);
  next.everPublished.add(record.holdoutReference);
  next.latestReference = record.holdoutReference;
  next.changedAt = record.timestamp;
  next.owed = record.owed;
  if (record.burnedId !== undefined) next.burned.push(record.burnedId);
  suites.set(record.suite, next);
}
