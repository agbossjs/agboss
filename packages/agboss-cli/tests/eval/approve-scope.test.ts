/** #1589: what `eval approve` and `eval deprecate` refuse for the nodes and the cases an intent change names. */
import { describe, expect, it } from "vitest";
import {
  ChangeKind,
  type IntentChange,
  type ItemStatus,
  type VerifiedRecord,
} from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { CliError } from "../../src/cli/errors.js";
import {
  activeCaseIdsOf,
  baseNodesOf,
  requireCovered,
  type SemanticItem,
} from "../../src/eval/approve-intent.js";

const intentOf = (scope: Partial<IntentChange["scope"]>) => ({
  itemId: "intent-change:desk/i",
  current: {
    hash: "h",
    intent: asFixture<IntentChange>({
      id: "i",
      workflow: "desk",
      statement: "s",
      scope: { cohorts: ["*"], ...scope },
    }),
  },
});
const item = (itemId: string, more: Partial<SemanticItem> = {}): SemanticItem => ({
  itemId,
  moves: ["expected"],
  baseCohorts: ["*"],
  invariant: false,
  ...more,
});
const refusal = (scope: Partial<IntentChange["scope"]>, items: SemanticItem[]) => {
  try {
    requireCovered("eval approve", intentOf(scope), items);
  } catch (caught) {
    return caught as CliError;
  }
  return undefined;
};
const head = (nodes?: string[]) =>
  asFixture<VerifiedRecord>({ entry: { changeKind: ChangeKind.Semantic, nodes } });

describe("requireCovered holds an item to the nodes and the cases of the scope", () => {
  it("AC1: an item of another node is refused, naming the intent's nodes and the item's", () => {
    const error = refusal({ nodes: ["a"] }, [item("case:s/c", { baseNodes: ["b"] })]);
    expect([error?.kind, error?.code]).toEqual(["usage", "eval.intent-scope"]);
    expect(error?.message).toBe(
      "agboss eval approve: the scope of intent-change:desk/i does not cover case:s/c: its scope names nodes (a), which do not cover the nodes it ran when it was approved (b)",
    );
    expect(
      refusal({ nodes: ["a"] }, [item("case:s/c", { baseNodes: ["a", "b"] })]),
    ).toBeUndefined();
    // nodes nobody recorded and nothing could read fail closed
    expect(refusal({ nodes: ["a"] }, [item("case:s/c")])?.code).toBe("eval.intent-scope");
  });

  it("AC2: a neighbour case, and a suite policy over cases the scope does not name, are refused", () => {
    const scope = { cases: ["s/c1"] };
    expect(refusal(scope, [item("case:s/c1")])).toBeUndefined();
    expect(refusal(scope, [item("case:s/c2")])?.message).toContain("do not include case:s/c2");
    const policy = (ids: string[]) => item("suite-policy:s", { suiteCaseIds: ids });
    expect(refusal(scope, [policy(["case:s/c1"])])).toBeUndefined();
    expect(refusal(scope, [policy(["case:s/c1", "case:s/c2"])])?.code).toBe("eval.intent-scope");
  });

  it("several misses are told together, each with its item, in order", () => {
    const error = refusal({ nodes: ["a"] }, [
      item("case:s/c1", { baseNodes: ["b"] }),
      item("case:s/c2", { baseNodes: ["c"] }),
    ]);
    expect(error?.message).toBe(
      "agboss eval approve: the scope of intent-change:desk/i does not cover case:s/c1: its scope names nodes (a), which do not cover the nodes it ran when it was approved (b); case:s/c2: its scope names nodes (a), which do not cover the nodes it ran when it was approved (c)",
    );
  });

  it("a miss of the cohorts keeps its words; the cohorts are said first", () => {
    const error = refusal({ cohorts: ["region:eu"], nodes: ["a"] }, [
      item("case:s/c", { baseCohorts: ["region:us"], baseNodes: ["b"] }),
    ]);
    expect(error?.message).toBe(
      "agboss eval approve: the scope of intent-change:desk/i (region:eu) does not cover the cohorts case:s/c had when it was approved (region:us)",
    );
  });
});

describe("what an item was when it was approved", () => {
  it("is the nodes its records say, else the ones the application runs now; unknown when one of them cannot be read", () => {
    expect(baseNodesOf([head(["b", "a"]), head(["c"])], ["x"])).toEqual(["a", "b", "c"]);
    expect(baseNodesOf([head(undefined)], ["x"])).toEqual(["x"]);
    expect(baseNodesOf([head(["a"]), head(undefined)], ["x"])).toEqual(["a", "x"]);
    expect(baseNodesOf([head(undefined)], undefined)).toBeUndefined();
    expect(baseNodesOf([head(["a"]), head(undefined)], undefined)).toBeUndefined();
    expect(baseNodesOf([head(undefined), head(["a"])], undefined)).toBeUndefined();
    expect(baseNodesOf([head(["a"])], undefined)).toEqual(["a"]);
    // an item no record holds yet is what the application runs now
    expect(baseNodesOf([], ["x"])).toEqual(["x"]);
  });

  it("the active cases of a suite are its signed cases that no retirement closed, sorted", () => {
    const status = (itemId: string, changeKind: ChangeKind) =>
      asFixture<ItemStatus>({
        itemId,
        heads: [asFixture<VerifiedRecord>({ entry: { changeKind } })],
      });
    expect(
      activeCaseIdsOf(
        asFixture([
          status("case:s/b", ChangeKind.Structural),
          status("case:s/a", ChangeKind.Semantic),
          status("case:s/gone", ChangeKind.Retire),
          status("case:other/x", ChangeKind.Structural),
          status("suite-policy:s", ChangeKind.Structural),
          asFixture<ItemStatus>({ itemId: "case:s/new", heads: [] }),
        ]),
        "s",
      ),
    ).toEqual(["case:s/a", "case:s/b"]);
  });
});
