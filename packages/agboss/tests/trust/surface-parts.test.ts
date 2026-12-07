/** #1466 — a surface from its parts, what changed between two part lists, and what a derived artifact does not match. */
import { describe, expect, it } from "vitest";
import { caseSurfaceOf } from "../../src/eval/surface/case-surface.js";
import { evalCase } from "../../src/eval/suite/cases.js";
import {
  canonicalDigest,
  canonicalJson,
  sha256Hex,
  SURFACE_FORMAT_VERSION,
} from "../../src/trust/canonical.js";
import {
  BoundMismatch,
  SurfaceKind,
  diffParts,
  itemIdOf,
  surfaceOf,
  unmatchedMessageOf,
  unmatchedSurfaces,
} from "../../src/trust/surface.js";

describe("diffParts", () => {
  it("names the parts that changed, the ones added and the ones removed, each list sorted", () => {
    expect(
      diffParts(
        { z: "1", d: "1", a: "1", same: "1", m: "1" },
        { same: "1", y: "2", c: "2", d: "2", z: "2", n: "2" },
      ),
    ).toEqual({
      changed: ["d", "z"],
      added: ["c", "n", "y"],
      removed: ["a", "m"],
    });
  });

  it("a part held by both with the same digest is none of the three", () => {
    expect(diffParts({ a: "1" }, { a: "1" })).toEqual({ changed: [], added: [], removed: [] });
    expect(diffParts({}, {})).toEqual({ changed: [], added: [], removed: [] });
  });

  it("a part only after is added, only before is removed, and neither is changed", () => {
    expect(diffParts({}, { a: "1" })).toEqual({ changed: [], added: ["a"], removed: [] });
    expect(diffParts({ a: "1" }, {})).toEqual({ changed: [], added: [], removed: ["a"] });
  });
});

describe("surfaceOf", () => {
  it("digests each part, leaves out a part that is undefined, and lists the parts in name order", () => {
    const surface = surfaceOf(SurfaceKind.Case, "case:s/a", {
      z: 1,
      a: "x",
      gone: undefined,
      m: [1],
    });
    expect(Object.keys(surface.parts)).toEqual(["a", "m", "z"]);
    expect(surface.parts).toEqual({
      a: canonicalDigest("x"),
      m: canonicalDigest([1]),
      z: canonicalDigest(1),
    });
    expect(surface.itemId).toBe("case:s/a");
    expect(surface.kind).toBe("case");
    expect(surface.formatVersion).toBe(SURFACE_FORMAT_VERSION);
  });

  it("the hash is the digest of the format version, the kind and the digests of the parts: not of the item id", () => {
    const surface = surfaceOf(SurfaceKind.Judge, "judge:j", { a: 1 });
    expect(surface.hash).toBe(
      sha256Hex(
        canonicalJson({
          format: SURFACE_FORMAT_VERSION,
          kind: "judge",
          parts: { a: canonicalDigest(1) },
        }),
      ),
    );
    expect(surfaceOf(SurfaceKind.Judge, "judge:other", { a: 1 }).hash).toBe(surface.hash);
    expect(surfaceOf(SurfaceKind.Case, "judge:j", { a: 1 }).hash).not.toBe(surface.hash);
    expect(surfaceOf(SurfaceKind.Judge, "judge:j", { a: 2 }).hash).not.toBe(surface.hash);
  });

  it("the order the parts were given in changes nothing", () => {
    const one = surfaceOf(SurfaceKind.Case, "c", { b: 1, a: 2 });
    const two = surfaceOf(SurfaceKind.Case, "c", { a: 2, b: 1 });
    expect(one).toEqual(two);
    expect(Object.keys(one.parts)).toEqual(["a", "b"]);
  });

  it("item ids are written the way the ledger names them", () => {
    expect(itemIdOf.case("desk", "refund")).toBe("case:desk/refund");
    expect(itemIdOf.suitePolicy("desk")).toBe("suite-policy:desk");
    expect(itemIdOf.judge("grounded")).toBe("judge:grounded");
    expect(itemIdOf.projectPolicy).toBe("project-policy");
  });
});

describe("unmatchedSurfaces", () => {
  it("is empty when every item matches", () => {
    expect(unmatchedSurfaces({ a: "1", b: "2" }, { b: "2", a: "1" })).toEqual([]);
    expect(unmatchedSurfaces({}, {})).toEqual([]);
  });

  it("names each mismatch by item, sorted by item, with only the values that exist", () => {
    expect(unmatchedSurfaces({ z: "1", b: "1", m: "1" }, { z: "2", a: "1", m: "1" })).toStrictEqual(
      [
        { itemId: "a", reason: BoundMismatch.Unbound, current: "1" },
        { itemId: "b", reason: BoundMismatch.Removed, recorded: "1" },
        { itemId: "z", reason: BoundMismatch.Changed, recorded: "1", current: "2" },
      ],
    );
  });

  it("the message names every surface and its reason and carries no value", () => {
    const findings = unmatchedSurfaces({ b: "secret-1" }, { a: "secret-2" });
    expect(unmatchedMessageOf("the baseline", findings)).toBe(
      "[eval.surface-mismatch] the baseline was produced from other surfaces: a (unbound), b (removed)",
    );
  });
});

describe("caseSurfaceOf and the error a case expects (#886)", () => {
  const surfaceOfCase = (extra: object) =>
    caseSurfaceOf({ name: "s" }, evalCase({ name: "c", turns: [{ input: "hi" }], ...extra }));

  it("a case that expects an error carries it as a part, whether a code or a class, and changes with the code", () => {
    const none = surfaceOfCase({});
    const byCode = surfaceOfCase({ expectedError: "E_X" });
    const byClass = surfaceOfCase({ expectedError: { code: "E_X" } });
    expect("expectedError" in none.parts).toBe(false);
    expect(byCode.parts.expectedError).toBe(canonicalDigest("E_X"));
    expect(byClass.parts.expectedError).toBe(byCode.parts.expectedError);
    expect(byCode.hash).not.toBe(none.hash);
    expect(surfaceOfCase({ expectedError: "E_Y" }).hash).not.toBe(byCode.hash);
  });
});
