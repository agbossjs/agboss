import type { HoldoutBundle } from "./bundle.js";
import type { HoldoutState } from "./chain.js";
import { owedAfter } from "./chain-sets.js";
import type { NextPlace } from "./append.js";
import type { CustodianPayload, SignedCase } from "./records.js";
import { HoldoutRefusal, HoldoutUnavailableError } from "./refusal.js";

/**
 * What the custodian signs (#1468, decision 127): a change of the set of a suite — a first publication, a migration's new
 * version (the old stays in force until the pull request merges), a rotation to fresh cases, or a burn of a case that had to be
 * opened. Every change is a new immutable reference; none touches what `main` pins until a pull request pins the new one.
 */
export type CustodianChange =
  | {
      readonly kind: "publish" | "rotate";
      readonly suite: string;
      readonly reference: string;
      readonly bundle: HoldoutBundle;
      /** References taken out of use with this record: a rotation that retires the set it replaces. */
      readonly retires?: readonly string[];
    }
  | {
      readonly kind: "burn";
      readonly suite: string;
      readonly reference: string;
      /** The set that is left once the case is out. */
      readonly remaining: HoldoutBundle;
      readonly burnedId: string;
    };

/** The cases of a set as signed: by opaque id, sorted by the code units of the ids. */
export function signedCasesOf(bundle: HoldoutBundle): readonly SignedCase[] {
  const hashes = new Map(bundle.cases.map((one) => [one.id, one.surfaceHash]));
  return [...hashes.keys()].sort().map((id) => ({ id, surfaceHash: String(hashes.get(id)) }));
}

/** The payload of a custodian change on the state as it is; refuses (as unavailable) one that cannot follow it. */
export function custodianPayloadOf(
  state: HoldoutState,
  change: CustodianChange,
  place: NextPlace,
): CustodianPayload {
  const suite = state.suites.get(change.suite);
  const bundle = change.kind === "burn" ? change.remaining : change.bundle;
  const items = signedCasesOf(bundle);
  if (change.kind === "burn") {
    if (suite === undefined)
      throw new HoldoutUnavailableError({ reason: HoldoutRefusal.StateInvalid });
    // every set that still holds the opened case is out of use: it is no longer hidden
    const retires = [...suite.sets]
      .filter(([, held]) => held.some((one) => one.id === change.burnedId))
      .map(([reference]) => reference)
      .sort();
    return {
      ...place,
      suite: change.suite,
      kind: "burn",
      holdoutReference: change.reference,
      items,
      retires,
      burnedId: change.burnedId,
      owed: owedAfter("burn", items, suite),
    };
  }
  const base = suite ?? {
    owed: 0,
    sets: new Map<string, readonly SignedCase[]>(),
    // Stryker disable next-line StringLiteral: equivalent: only a rotation reads it, and it finds no set under any name here
    latestReference: "",
  };
  return {
    ...place,
    suite: change.suite,
    kind: change.kind,
    holdoutReference: change.reference,
    items,
    retires: [...(change.retires ?? [])].sort(),
    owed: owedAfter(change.kind, items, base),
  };
}
