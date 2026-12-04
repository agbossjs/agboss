/** #866 AC3, decision 126 — every dependency that nothing pins is an alternative explanation, listed once. */
import { describe, expect, it } from "vitest";
import { unpinnedDependenciesOf } from "../../src/eval/drift/index.js";

describe("unpinnedDependenciesOf", () => {
  it("a model named by an alias is unpinned; a dated name or an explicit snapshot is pinned", () => {
    const found = unpinnedDependenciesOf({
      models: [
        { component: "triage", model: "gpt-4.1" },
        { component: "writer", model: "gpt-4.1-2025-04-14" },
        { component: "router", model: "fast", modelSnapshot: "2026-01-02" },
      ],
    });
    expect(found.map((one) => [one.kind, one.name])).toEqual([["model-alias", "triage"]]);
    expect(found[0]?.detail).toContain("gpt-4.1");
  });

  it("a knowledge base with no version and no fingerprint is unpinned", () => {
    const found = unpinnedDependenciesOf({
      rags: [
        { name: "Policies", isPinned: false },
        { name: "Faq", isPinned: true },
      ],
    });
    expect(found.map((one) => [one.kind, one.name])).toEqual([["rag", "Policies"]]);
    expect(found[0]?.detail).toContain("no version and no fingerprint()");
  });

  it("every live boundary of a Live run is unpinned, whatever its kind", () => {
    const kinds = ["live-tool", "live-mcp", "live-a2a", "live-action", "live-channel"] as const;
    const found = unpinnedDependenciesOf({
      liveBoundaries: kinds.map((kind) => ({ kind, name: `n-${kind}` })),
    });
    expect(found.map((one) => one.kind)).toEqual([...kinds]);
    for (const one of found) expect(one.detail).toContain("for real");
    expect(new Set(found.map((one) => one.detail)).size).toBe(kinds.length);
  });

  it("the three classes come in a fixed order, and a dependency listed twice is listed once", () => {
    const found = unpinnedDependenciesOf({
      liveBoundaries: [
        { kind: "live-tool", name: "t" },
        { kind: "live-tool", name: "t" },
      ],
      rags: [{ name: "r", isPinned: false }],
      models: [
        { component: "m", model: "alias" },
        { component: "m", model: "alias" },
      ],
    });
    expect(found.map((one) => one.kind)).toEqual(["model-alias", "rag", "live-tool"]);
  });

  it("the same name of two kinds is two dependencies", () => {
    expect(
      unpinnedDependenciesOf({
        rags: [{ name: "x", isPinned: false }],
        liveBoundaries: [{ kind: "live-tool", name: "x" }],
      }),
    ).toHaveLength(2);
  });

  it("nothing known lists nothing", () => {
    expect(unpinnedDependenciesOf({})).toEqual([]);
  });
});
