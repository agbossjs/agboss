/** #1589: the nodes a signature records of a case and of a suite's policy, and keeps on a retirement. */
import { describe, expect, it } from "vitest";
import {
  ChangeKind,
  SurfaceKind,
  type ItemStatus,
  type Surface,
  type VerifiedRecord,
} from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { itemsToSign, retirement } from "../../src/eval/approve-items.js";

const surfaceOf = (itemId: string, kind: SurfaceKind): Surface =>
  asFixture<Surface>({ itemId, kind, hash: "h", parts: {}, sourceDigest: "d" });

describe("what a signature records of the nodes of an item", () => {
  const ids = {
    case: ["case:s/c", SurfaceKind.Case],
    policy: ["suite-policy:s", SurfaceKind.SuitePolicy],
    judge: ["judge:j", SurfaceKind.Judge],
    intent: ["intent-change:w/i", SurfaceKind.IntentChange],
  } as const;
  const sign = (id: keyof typeof ids, nodes: readonly string[] | undefined) => {
    const [itemId, kind] = ids[id];
    const found = {
      surfaces: new Map([[itemId, surfaceOf(itemId, kind)]]),
      cohorts: new Map<string, readonly string[]>(),
      nodes: new Map(nodes === undefined ? [] : [[itemId, nodes]]),
      sourceProblems: [],
    };
    const how = {
      kind: ChangeKind.Structural,
      reason: undefined,
      semanticIds: new Set<string>(),
      intentChangeId: undefined,
    };
    const [item] = itemsToSign(found, [asFixture<ItemStatus>({ itemId, heads: [] })], how);
    return item;
  };

  it("are recorded on a case and on a suite's policy that run some", () => {
    expect(sign("case", ["b", "a"])?.nodes).toEqual(["b", "a"]);
    expect(sign("policy", ["a"])?.nodes).toEqual(["a"]);
  });

  it("are left out for an item that runs none, for one that is not a case or a policy, and for one nobody knows", () => {
    for (const id of ["case", "policy"] as const) {
      expect(Object.keys(sign(id, []) ?? {})).not.toContain("nodes");
      expect(Object.keys(sign(id, undefined) ?? {})).not.toContain("nodes");
    }
    for (const id of ["judge", "intent"] as const)
      expect(Object.keys(sign(id, ["a"]) ?? {})).not.toContain("nodes");
  });
});

describe("what a retirement keeps of the nodes", () => {
  const head = (changeKind: ChangeKind, nodes?: string[]): VerifiedRecord =>
    asFixture<VerifiedRecord>({
      entry: { itemId: "case:s/c", itemKind: "case", surfaceHash: "h", changeKind, nodes },
    });
  const retire = (heads: VerifiedRecord[]) =>
    retirement(
      "case:s/c",
      new Map([["case:s/c", heads]]),
      new Map(),
      "gone",
      undefined,
      ChangeKind.Retire,
    );

  it("is the sorted union of the nodes the live records recorded", () => {
    const retired = retire([
      head(ChangeKind.Structural, ["b", "a"]),
      head(ChangeKind.Semantic, ["c", "a"]),
      head(ChangeKind.Retire, ["ignored"]),
    ]);
    expect(retired.nodes).toEqual(["a", "b", "c"]);
  });

  it("is none where no live record recorded any; a record without them adds none to the others'", () => {
    expect(Object.keys(retire([head(ChangeKind.Structural)]))).not.toContain("nodes");
    expect(retire([head(ChangeKind.Structural), head(ChangeKind.Semantic, ["a"])]).nodes).toEqual([
      "a",
    ]);
    expect(
      Object.keys(retire([head(ChangeKind.Retire, ["x"]), head(ChangeKind.Structural)])),
    ).not.toContain("nodes");
  });
});
