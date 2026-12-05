import { describe, expect, it } from "vitest";
import {
  deferOf,
  deferralOf,
  problemOf,
  sourceDigestOf,
  type StaticDigests,
} from "../../src/eval/source-digest/types.js";
import { decoratorOfMarker, markerOf } from "../../src/eval/source-digest/opaque.js";
import type { SourceComponent } from "../../src/analysis/components.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

/** #1467: how an item finds its deferral and its digest, and the small notes a run keeps. */

const digests = (parts: {
  items?: Record<string, string>;
  dynamicSuites?: Record<string, string>;
  deferred?: Record<string, readonly string[]>;
}): StaticDigests => ({
  items: new Map(Object.entries(parts.items ?? {})),
  dynamicSuites: new Map(Object.entries(parts.dynamicSuites ?? {})),
  deferred: new Map(Object.entries(parts.deferred ?? {})),
  problems: [],
});

describe("deferralOf", () => {
  const found = digests({
    deferred: { "case:desk/a": ["own"], "suite-cases:desk": ["suite"], "judge:desk": ["judge"] },
  });
  it("is the item's own reasons first", () => {
    expect(deferralOf(found, "case:desk/a")).toEqual(["own"]);
    expect(deferralOf(found, "judge:desk")).toEqual(["judge"]);
  });
  it("is its suite's for a case that has none of its own, whatever the case's name", () => {
    expect(deferralOf(found, "case:desk/b")).toEqual(["suite"]);
    expect(deferralOf(found, "case:desk")).toEqual(["suite"]);
  });
  it("is none for a case of another suite and for an id that is no case's", () => {
    expect(deferralOf(found, "case:other/a")).toBeUndefined();
    expect(deferralOf(found, "judgedesk/a")).toBeUndefined();
    expect(deferralOf(found, "xcase:desk/a")).toBeUndefined();
    expect(deferralOf(found, "suite-policy:desk")).toBeUndefined();
  });
  it("is none for an id that is no case's even where a suite is named `undefined`", () => {
    expect(
      deferralOf(digests({ deferred: { "suite-cases:undefined": ["suite"] } }), "judge:desk"),
    ).toBeUndefined();
  });
  it("reads a suite with an empty name as it is written", () => {
    expect(deferralOf(digests({ deferred: { "suite-cases:": ["empty"] } }), "case:/a")).toEqual([
      "empty",
    ]);
  });
});

describe("sourceDigestOf", () => {
  const found = digests({
    items: { "case:desk/a": "own", "judge:desk": "judge" },
    dynamicSuites: { desk: "suite", "": "empty" },
  });
  it("is the item's own digest first", () => {
    expect(sourceDigestOf(found, "case:desk/a")).toBe("own");
    expect(sourceDigestOf(found, "judge:desk")).toBe("judge");
  });
  it("is its suite's for a case with none of its own", () => {
    expect(sourceDigestOf(found, "case:desk/b")).toBe("suite");
    expect(sourceDigestOf(found, "case:desk")).toBe("suite");
    expect(sourceDigestOf(found, "case:/a")).toBe("empty");
  });
  it("is none for an id that is no case's even where a suite has no name", () => {
    const keyed = digests({});
    (keyed.dynamicSuites as Map<unknown, string>).set(undefined, "suite");
    expect(sourceDigestOf(keyed, "judge:desk")).toBeUndefined();
  });
  it("is none for a case of another suite and for an id that is no case's", () => {
    expect(sourceDigestOf(found, "case:other/a")).toBeUndefined();
    expect(sourceDigestOf(found, "judgedesk/a")).toBeUndefined();
    expect(sourceDigestOf(found, "xcase:desk/a")).toBeUndefined();
    expect(sourceDigestOf(found, "suite-policy:desk")).toBeUndefined();
  });
});

describe("the notes of a run", () => {
  it("deferOf adds reasons, in order, and none for none", () => {
    const run = { deferred: new Map<string, readonly string[]>() };
    deferOf(run, "case:a/b", []);
    expect(run.deferred.has("case:a/b")).toBe(false);
    deferOf(run, "case:a/b", ["one"]);
    deferOf(run, "case:a/b", ["two", "three"]);
    expect(run.deferred.get("case:a/b")).toEqual(["one", "two", "three"]);
  });

  it("problemOf notes a problem once", () => {
    const run = { problems: [] as { file: string; message: string }[] };
    problemOf(run, "a.ts", "m");
    problemOf(run, "a.ts", "m");
    problemOf(run, "a.ts", "n");
    problemOf(run, "b.ts", "m");
    expect(run.problems).toEqual([
      { file: "a.ts", message: "m" },
      { file: "a.ts", message: "n" },
      { file: "b.ts", message: "m" },
    ]);
  });
});

describe("the marker of a component", () => {
  const component = asFixture<SourceComponent>({ decorator: "Judge", className: "Refunds" });
  it("is its decorator and its class, and gives the decorator back", () => {
    expect(markerOf(component)).toBe("component:Judge:Refunds");
    expect(decoratorOfMarker("component:Judge:Refunds")).toBe("Judge");
  });
  it("gives no decorator for a text that is no marker", () => {
    expect(decoratorOfMarker("component")).toBe("");
  });
});
