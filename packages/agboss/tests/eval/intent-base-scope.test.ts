/** #1589 — what an item was when the base signed it, for the scope of an intent change: its suite, its nodes, the cases of its suite. */
import { describe, expect, it } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";
import { ChangeKind, type VerifiedRecord } from "../../src/trust/ledger.js";
import type { IntentCheckContext } from "../../src/eval/intent/intent-check-types.js";
import {
  activeCasesOf,
  baseNodesOf,
  suiteCaseIdsOf,
  suiteOf,
} from "../../src/eval/intent/intent-base-scope.js";

/** A record of `itemId` in batch `at` (the order of the ledger), by a signer in `status`. */
const recordOf = (
  itemId: string,
  at: number,
  more: { nodes?: string[]; changeKind?: ChangeKind; status?: "active" | "revoked" } = {},
): VerifiedRecord =>
  asFixture<VerifiedRecord>({
    entry: {
      recordId: `r-${itemId}-${String(at)}`,
      itemId,
      changeKind: more.changeKind ?? ChangeKind.Structural,
      ...(more.nodes === undefined ? {} : { nodes: more.nodes }),
    },
    batch: { batchId: `b${String(at)}` },
    signer: { status: more.status ?? "active" },
  });

const contextOf = (
  records: readonly VerifiedRecord[],
  fallbackNodes?: ReadonlyMap<string, readonly string[]>,
): IntentCheckContext =>
  asFixture<IntentCheckContext>({
    input: { fallbackNodes },
    at: (one: VerifiedRecord) => Number(one.batch.batchId.slice(1)),
    all: records,
  });

describe("the suite of an item", () => {
  it("is the suite of a suite policy, or of a case; none for anything else", () => {
    expect(suiteOf("suite-policy:refunds")).toBe("refunds");
    expect(suiteOf("case:refunds/old-order")).toBe("refunds");
    expect(suiteOf("case:a/b/c")).toBe("a");
    expect(suiteOf("case:refunds")).toBeUndefined();
    expect(suiteOf("case:/c")).toBeUndefined();
    expect(suiteOf("xcase:refunds/c")).toBeUndefined();
    expect(suiteOf("judge:refunds/c")).toBeUndefined();
    expect(suiteOf("intent-change:desk/i")).toBeUndefined();
  });
});

describe("the nodes of an item when the base signed it", () => {
  const itemId = "case:refunds/c1";

  it("are the sorted union of what its records recorded", () => {
    const before = [
      recordOf(itemId, 1, { nodes: ["b", "a"] }),
      recordOf(itemId, 2, { nodes: ["c", "a"] }),
    ];
    expect(baseNodesOf(contextOf([]), itemId, before)).toEqual(["a", "b", "c"]);
  });

  it("are the base source's for a record that recorded none: by the item, else by its suite's policy; a record's own win", () => {
    const fallback = new Map([
      ["suite-policy:refunds", ["from-suite"]],
      [itemId, ["from-item"]],
    ]);
    const bare = [recordOf(itemId, 1)];
    expect(baseNodesOf(contextOf([], fallback), itemId, bare)).toEqual(["from-item"]);
    const suiteOnly = new Map([["suite-policy:refunds", ["from-suite"]]]);
    expect(baseNodesOf(contextOf([], suiteOnly), itemId, bare)).toEqual(["from-suite"]);
    expect(
      baseNodesOf(contextOf([], fallback), itemId, [recordOf(itemId, 1, { nodes: ["own"] })]),
    ).toEqual(["own"]);
    // a policy's record is its own suite's
    const policy = "suite-policy:refunds";
    expect(baseNodesOf(contextOf([], suiteOnly), policy, [recordOf(policy, 1)])).toEqual([
      "from-suite",
    ]);
  });

  it("are unknown, never guessed, when one record's cannot be read, or there is no record", () => {
    const fallback = new Map([["suite-policy:refunds", ["x"]]]);
    expect(baseNodesOf(contextOf([], fallback), itemId, [])).toBeUndefined();
    expect(baseNodesOf(contextOf([]), itemId, [recordOf(itemId, 1)])).toBeUndefined();
    expect(
      baseNodesOf(contextOf([]), itemId, [
        recordOf(itemId, 1, { nodes: ["a"] }),
        recordOf(itemId, 2),
      ]),
    ).toBeUndefined();
    expect(
      baseNodesOf(contextOf([]), itemId, [
        recordOf(itemId, 1),
        recordOf(itemId, 2, { nodes: ["a"] }),
      ]),
    ).toBeUndefined();
    // an item no suite is read from has no source to fall back on
    const other = "judge:j";
    const trap = new Map([...fallback, ["suite-policy:undefined", ["trap"]]]);
    expect(baseNodesOf(contextOf([], trap), other, [recordOf(other, 1)])).toBeUndefined();
  });
});

describe("the active cases of a suite when a record is signed", () => {
  const record = recordOf("suite-policy:s", 5);

  it("are its signed cases no retirement closed, of that suite only, sorted", () => {
    const all = [
      recordOf("case:s/b", 1),
      recordOf("case:s/a", 2),
      recordOf("case:s/gone", 1),
      recordOf("case:s/gone", 3, { changeKind: ChangeKind.Retire }),
      recordOf("case:s/renamed", 1),
      recordOf("case:s/renamed", 3, { changeKind: ChangeKind.Rename }),
      recordOf("case:sx/other", 1),
      recordOf("case:other/c", 1),
      recordOf("suite-policy:s", 1),
    ];
    expect(activeCasesOf(contextOf(all), record, "s")).toEqual(["case:s/a", "case:s/b"]);
  });

  it("count only what was signed in an earlier batch, by a signer not revoked", () => {
    const all = [
      recordOf("case:s/before", 4),
      recordOf("case:s/same-batch", 5),
      recordOf("case:s/after", 6),
      recordOf("case:s/revoked", 1, { status: "revoked" }),
    ];
    expect(activeCasesOf(contextOf(all), record, "s")).toEqual(["case:s/before"]);
  });

  it("the latest record of a case decides: a case signed again after its retirement is active", () => {
    const all = [
      recordOf("case:s/c", 1),
      recordOf("case:s/c", 2, { changeKind: ChangeKind.Retire }),
      recordOf("case:s/c", 3),
    ];
    expect(activeCasesOf(contextOf(all), record, "s")).toEqual(["case:s/c"]);
  });

  it("are asked for a suite policy only", () => {
    const all = [recordOf("case:s/a", 1)];
    expect(suiteCaseIdsOf(contextOf(all), record, "suite-policy:s")).toEqual(["case:s/a"]);
    expect(suiteCaseIdsOf(contextOf(all), record, "case:s/a")).toBeUndefined();
    expect(suiteCaseIdsOf(contextOf(all), record, "judge:s")).toBeUndefined();
  });
});
