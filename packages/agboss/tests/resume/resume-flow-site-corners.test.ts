import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import { acrossEdge, MAX_WALK_SCOPES, reach, walkFrom } from "../../src/resume/resume-flow.js";
import { dtoReasons, dtosOfSlot, schemaReasons, type Site } from "../../src/resume/resume-site.js";
import {
  SeenStatus,
  type ResumeEdge,
  type ResumeScope,
  type WorkflowResumeContract,
} from "../../src/resume/resume-snapshot.js";

/**
 * #1465 the corners of the walk over the new graph and of the schema reasons of a site: the bound on the scopes of a
 * node, a walk with no seed, scopes that differ in order only, a cycle, and a DTO the new build no longer has.
 */

const edge = (from: string, to: string, over: Partial<ResumeEdge> = {}): ResumeEdge => ({
  from,
  to,
  kind: "next",
  writes: [],
  ...over,
});

const contractOf = (edges: readonly ResumeEdge[]): WorkflowResumeContract =>
  asFixture<WorkflowResumeContract>({ edges, schemas: {} });

const seed = (...slots: string[]): ResumeScope =>
  slots.map((slot) => ({ slot, status: SeenStatus.Current }));

describe("#1465 the walk over the new graph", () => {
  it("without a seed it starts at the node with an empty scope", () => {
    const walk = walkFrom(
      contractOf([edge("a", "b", { writes: [{ slot: "x", isOptional: false }] })]),
      "a",
      [],
    );

    expect(walk.isTooLarge).toBe(false);
    expect([...walk.scopes.keys()].sort()).toEqual(["a", "b"]);
    expect(walk.scopes.get("a")).toEqual([new Map()]);
    expect(walk.scopes.get("b")).toEqual([new Map([["x", SeenStatus.Current]])]);
  });

  it("two scopes that differ in the order of their slots only are one scope", () => {
    const walk = walkFrom(contractOf([]), "a", [seed("x", "y"), seed("y", "x")]);

    expect(walk.scopes.get("a")).toHaveLength(1);
  });

  it("a cycle ends: the scopes it comes back with are known", () => {
    const walk = walkFrom(
      contractOf([
        edge("a", "b", { writes: [{ slot: "x", isOptional: false }] }),
        edge("b", "a"),
        edge("b", "c"),
      ]),
      "a",
      [seed()],
    );

    expect(walk.isTooLarge).toBe(false);
    expect(walk.scopes.get("a")).toHaveLength(2);
    expect(walk.scopes.get("c")).toHaveLength(1);
  });

  it("a node holds as many distinct scopes as the bound and not one more", () => {
    const seeds = (count: number): ResumeScope[] =>
      Array.from({ length: count }, (_, index) => seed(`slot-${String(index)}`));

    const atBound = walkFrom(contractOf([]), "a", seeds(MAX_WALK_SCOPES));
    const over = walkFrom(contractOf([]), "a", seeds(MAX_WALK_SCOPES + 1));

    expect(atBound.isTooLarge).toBe(false);
    expect(atBound.scopes.get("a")).toHaveLength(MAX_WALK_SCOPES);
    expect(over.isTooLarge).toBe(true);
    expect(over.scopes.get("a")).toHaveLength(MAX_WALK_SCOPES);
  });

  it("an edge without settled answers changes only what it writes", () => {
    const scope = new Map([["x", SeenStatus.Maybe]]);

    expect(acrossEdge(scope, edge("a", "b"))).toEqual([scope]);
    expect(
      acrossEdge(scope, edge("a", "b", { settled: [{ slot: "y", isSeveral: false }] })),
    ).toEqual([
      new Map([
        ["x", SeenStatus.Maybe],
        ["y", SeenStatus.Maybe],
      ]),
    ]);
  });

  it("reach follows the edges it accepts only", () => {
    const edges = [edge("a", "b"), edge("b", "c", { kind: "error" })];

    expect([...reach(edges, ["a"])].sort()).toEqual(["a", "b", "c"]);
    expect([...reach(edges, ["a"], (one) => one.kind !== "error")].sort()).toEqual(["a", "b"]);
  });
});

describe("#1465 the reasons a DTO or a schema of a site gives", () => {
  const site = (sent: Record<string, object>, received: Record<string, object>): Site =>
    asFixture<Site>({
      point: { workflow: "w", node: "n" },
      old: { schemas: sent },
      next: { schemas: received },
    });

  it("a DTO the old build never sent has no reason, and one the new build lost says so", () => {
    const string = { type: "string" };

    expect(dtoReasons(site({}, { ADto: string }), "ADto")).toEqual([]);
    expect(dtoReasons(site({ ADto: string }, {}), "ADto")).toEqual([
      "ADto is no longer a DTO of the workflow",
    ]);
    expect(dtoReasons(site({ ADto: string }, { ADto: string }), "ADto")).toEqual([]);
  });

  it("a DTO whose schema narrowed is named with the reason", () => {
    const reasons = dtoReasons(
      site({ ADto: { type: "string" } }, { ADto: { type: "number" } }),
      "ADto",
    );

    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons.every((reason) => reason.startsWith("ADto: "))).toBe(true);
  });

  it("a schema that is gone is one reason, one that is there is compared", () => {
    expect(schemaReasons(undefined, { type: "string" })).toEqual(["it is gone"]);
    expect(schemaReasons({ type: "string" }, { type: "string" })).toEqual([]);
    expect(schemaReasons({ type: "number" }, { type: "string" }).length).toBeGreaterThan(0);
  });

  it("the DTOs a slot holds", () => {
    expect(dtosOfSlot("XDto")).toEqual(["XDto"]);
    expect(dtosOfSlot("list:XDto")).toEqual(["XDto"]);
    expect(dtosOfSlot("list:oneOf(ADto,BDto)")).toEqual(["ADto", "BDto"]);
  });
});
