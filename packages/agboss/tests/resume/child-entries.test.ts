import { describe, expect, it } from "vitest";
import {
  childEntriesOf,
  compatibleEntryKeys,
  entryKeyOf,
  mayContinueEntry,
} from "../../src/resume/child-entries.js";
import {
  SNAPSHOT_FORMAT_VERSION,
  type ResumeNode,
  type ResumeSnapshot,
  type WorkflowResumeContract,
} from "../../src/resume/resume-snapshot.js";

/**
 * #1465 part 2: the launch points of a queued child (`entryKey`) and whether another build may continue a child
 * queued at one — the launching node of its parent and the start of the child, both with the tree's root.
 */

const node = (over: Partial<ResumeNode> = {}): ResumeNode => ({
  kind: "step",
  reads: [],
  scopes: [],
  ...over,
});

const flow = (over: Partial<WorkflowResumeContract> = {}): WorkflowResumeContract => ({
  starts: ["start"],
  nodes: { start: node() },
  edges: [],
  schemas: {},
  launches: [],
  errorHandlers: [],
  contexts: { tenant: {}, execution: {} },
  limits: { maxSteps: 10 },
  piiHandedDown: "",
  fileProcessors: {},
  ...over,
});

/** A workflow whose node `launch` runs `child` as a child workflow. */
const launching = (
  child: string,
  over: Partial<WorkflowResumeContract> = {},
): WorkflowResumeContract =>
  flow({
    // the launching node first: a node that launches nothing comes after it
    nodes: {
      launch: node({ kind: "workflow", child: { workflow: child, outputs: [] } }),
      start: node(),
    },
    ...over,
  });

const snapshot = (workflows: Record<string, WorkflowResumeContract>): ResumeSnapshot => ({
  snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
  application: "shop",
  workflows,
});

const ENTRY = { root: "order", parent: "order", node: "launch", child: "pay" };

describe("the launch point of a queued child", () => {
  it("is named by the tree's root, the workflow of the launching node and the node", () => {
    expect(entryKeyOf(ENTRY)).toBe("order:order:launch");
    expect(entryKeyOf({ root: "r", parent: "p", node: "n" })).toBe("r:p:n");
  });

  it("is every node that launches a child, under every root whose tree holds its workflow", () => {
    const shop = snapshot({
      order: launching("pay"),
      pay: launching("ledger"),
      ledger: flow(),
      audit: flow(),
    });
    const keys = childEntriesOf(shop).map(entryKeyOf).sort();
    expect(keys).toEqual([
      // a direct child of the root: root and parent are one
      "order:order:launch",
      // the grandchild: launched from pay, a child of order, so its tree is order's
      "order:pay:launch",
      // pay is a root of its own too
      "pay:pay:launch",
    ]);
  });

  it("follows a launch as deep as it goes: a grandchild's own launch is under the root too", () => {
    const deep = snapshot({
      order: launching("pay"),
      pay: launching("ledger"),
      ledger: launching("notify"),
      notify: flow(),
    });

    expect(childEntriesOf(deep).map(entryKeyOf).sort()).toEqual([
      "ledger:ledger:launch",
      "order:ledger:launch",
      "order:order:launch",
      "order:pay:launch",
      "pay:ledger:launch",
      "pay:pay:launch",
    ]);
  });

  it("is finite for a workflow that launches itself", () => {
    const loop = snapshot({ tree: launching("tree") });
    expect(childEntriesOf(loop)).toEqual([
      { root: "tree", parent: "tree", node: "launch", child: "tree" },
    ]);
  });

  it("is none for a workflow that launches nothing, or whose child is no workflow of the snapshot", () => {
    expect(childEntriesOf(snapshot({ solo: flow() }))).toEqual([]);
    expect(childEntriesOf(snapshot({ order: launching("missing") })).map(entryKeyOf)).toEqual([
      "order:order:launch",
    ]);
  });
});

describe("whether another build may continue a child queued at a launch point", () => {
  const old = snapshot({ order: launching("pay"), pay: flow() });

  it("may, when the two builds say the same", () => {
    expect(mayContinueEntry(old, old, ENTRY)).toBe(true);
    expect(compatibleEntryKeys(old, old)).toEqual(["order:order:launch"]);
  });

  it("may, for a child the old snapshot does not know: only the parent's node is read", () => {
    const unknown = snapshot({ order: launching("pay") });

    expect(mayContinueEntry(unknown, unknown, ENTRY)).toBe(true);
    expect(
      mayContinueEntry(unknown, snapshot({ order: flow({ nodes: { start: node() } }) }), ENTRY),
    ).toBe(false);
  });

  it("may not, when the parent has no such launching node now", () => {
    const next = snapshot({ order: flow(), pay: flow() });
    expect(mayContinueEntry(old, next, ENTRY)).toBe(false);
    expect(compatibleEntryKeys(old, next)).toEqual([]);
  });

  it("may not, when the launching node is another kind of node now", () => {
    const next = snapshot({
      order: flow({ nodes: { start: node(), launch: node({ kind: "action" }) } }),
      pay: flow(),
    });
    expect(mayContinueEntry(old, next, ENTRY)).toBe(false);
  });

  it("may not, when the child workflow is gone", () => {
    const next = snapshot({ order: launching("pay") });
    expect(mayContinueEntry(old, next, ENTRY)).toBe(false);
  });

  it("may not, when the start of the child is another kind of node now", () => {
    const next = snapshot({
      order: launching("pay"),
      pay: flow({ nodes: { start: node({ kind: "action" }) } }),
    });
    expect(mayContinueEntry(old, next, ENTRY)).toBe(false);
  });

  it("may not, when the child has a start the new build lacks (every start of the child is checked)", () => {
    const two = snapshot({
      order: launching("pay"),
      pay: flow({ starts: ["start", "second"], nodes: { start: node(), second: node() } }),
    });
    const next = snapshot({ order: launching("pay"), pay: flow() });
    expect(mayContinueEntry(two, next, ENTRY)).toBe(false);
  });

  it("may not, when what the tree's root hands down changed: the child is read with its root", () => {
    const next = snapshot({
      order: launching("pay", { piiHandedDown: "another-policy" }),
      pay: flow(),
    });
    expect(mayContinueEntry(old, next, ENTRY)).toBe(false);
  });

  it("may, when only an entry's own workflow is unrelated to the change", () => {
    const wide = snapshot({ order: launching("pay"), pay: flow(), audit: flow() });
    const next = snapshot({
      order: launching("pay"),
      pay: flow(),
      audit: flow({ nodes: { start: node({ kind: "action" }) } }),
    });
    expect(mayContinueEntry(wide, next, ENTRY)).toBe(true);
  });

  it("keeps the entries the new build proves and drops the others", () => {
    const wide = snapshot({ order: launching("pay"), pay: launching("ledger"), ledger: flow() });
    const next = snapshot({ order: launching("pay"), pay: flow(), ledger: flow() });
    expect(compatibleEntryKeys(wide, next)).toEqual(["order:order:launch"]);
  });
});
