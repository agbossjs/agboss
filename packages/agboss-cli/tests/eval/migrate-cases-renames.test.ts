import { describe, expect, it } from "vitest";
import { baselineRenamed, cassetteRenamed } from "../../src/eval/migrate-cases-rename-files.js";
import { classified, RenameKind } from "../../src/eval/migrate-cases-rename-plan.js";

/** #1031 AC4, Decision 134: what a node rename moves in a baseline and a model cassette, and how names are classified. */
const MAP = new Map([["old-agent", "new-agent"]]);

describe("baselineRenamed", () => {
  const baseline = (nodes: Record<string, unknown>, branches: string[]) =>
    JSON.stringify({
      sections: { full: { cases: [{ caseId: "a", nodes, branches }] } },
    });

  it("renames the node keys and both sides of a branch, keeps branches sorted, counts what moved", () => {
    const text = baseline({ "old-agent": { visits: 1 }, other: { visits: 2 } }, [
      "router>old-agent",
      "a-router>b",
    ]);
    const result = baselineRenamed(text, MAP);
    expect(result.changes).toBe(2);
    const section = (
      JSON.parse(result.text) as { sections: { full: { cases: Record<string, unknown>[] } } }
    ).sections.full.cases[0];
    expect(Object.keys(section?.nodes as object)).toEqual(["new-agent", "other"]);
    expect(section?.branches).toEqual(["a-router>b", "router>new-agent"]);
    expect(result.text.endsWith("\n")).toBe(true);
  });

  it("a baseline that names no renamed node is left byte for byte", () => {
    const text = baseline({ other: {} }, ["a>b"]);
    expect(baselineRenamed(text, MAP)).toEqual({ text, changes: 0 });
  });
});

describe("cassetteRenamed", () => {
  it("renames the component and the component of a <kind>:<component> key", () => {
    const text = JSON.stringify({
      version: 2,
      interactions: [
        { kind: "chat", key: "agent:old-agent", component: "old-agent" },
        { kind: "chat", key: "router:other", component: "other" },
        { kind: "chat", key: "agent:old-agent" },
      ],
    });
    const result = cassetteRenamed(text, MAP);
    expect(result.changes).toBe(2);
    expect(JSON.parse(result.text)).toEqual({
      version: 2,
      interactions: [
        { kind: "chat", key: "agent:new-agent", component: "new-agent" },
        { kind: "chat", key: "router:other", component: "other" },
        { kind: "chat", key: "agent:new-agent" },
      ],
    });
  });

  it("a cassette with none is unchanged", () => {
    const text = JSON.stringify({ version: 2, interactions: [] });
    expect(cassetteRenamed(text, MAP)).toEqual({ text, changes: 0 });
  });
});

describe("classified", () => {
  const known = { suites: ["s-eval-suite"], judges: ["j-judge"], nodes: ["new-agent", "both"] };

  it("by the new name: node, suite, judge", () => {
    expect(
      classified(
        new Map([
          ["a", "new-agent"],
          ["b", "s-eval-suite"],
          ["c", "j-judge"],
        ]),
        known,
      ).map((one) => one.kind),
    ).toEqual([RenameKind.Node, RenameKind.Suite, RenameKind.Judge]);
  });

  it("a name that is none of them, or two, is refused", () => {
    expect(() => classified(new Map([["a", "nowhere"]]), known)).toThrow(/no node, suite or judge/);
    expect(() => classified(new Map([["a", "both"]]), { ...known, judges: ["both"] })).toThrow(
      /more than one kind/,
    );
  });
});
