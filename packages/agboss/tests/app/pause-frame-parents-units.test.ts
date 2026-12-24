/**
 * The parents a pause's frame gives its execution, read from the launching steps its record keeps: each execution in
 * the workflow its launching step names, with the visit and the item it was launched in. A record that keeps none — or
 * not from the root on — is placed right under its root: what a hook writes is still the tree's.
 */
import { describe, expect, it, vi } from "vitest";
import { pauseFrameOf, type PauseTree } from "../../src/app/pause-frame.js";
import { DEFAULT_TENANT } from "../../src/flow/context/context-values.js";
import { executionsFromRootOf } from "../../src/flow/context/frame.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";

interface FakeDeps {
  readonly name: string;
  readonly graph: { readonly type: unknown; readonly nodes: ReadonlyMap<string, unknown> };
  readonly childDepsOf?: (component: unknown) => FakeDeps | undefined;
}

const leafOf = (name: string): FakeDeps => ({ name, graph: { type: Object, nodes: new Map() } });
const parentOf = (name: string, node: string, child: FakeDeps): FakeDeps => ({
  name,
  graph: { type: Object, nodes: new Map([[node, { component: node }]]) },
  childDepsOf: (component) => (component === node ? child : undefined),
});

const leaf = leafOf("leaf-workflow");
const middle = parentOf("middle-workflow", "leaf-node", leaf);
const root = parentOf("root-workflow", "middle-node", middle);

vi.mock("../../src/app/own-deps.js", () => ({
  ownDepsOf: (deps: FakeDeps, name: string) => (name === "leaf-workflow" ? leaf : deps),
}));
vi.mock("../../src/flow/runtime/workflow-keys.js", () => ({
  workflowIdentityOf: (deps: FakeDeps) => ({ name: deps.name, version: "2", type: Object }),
  joinKeysOf: () => ({ components: new Map() }),
  nodeRecordIn: () => ({ name: "n", kind: "agent" }),
  recordOfNode: (_own: unknown, name: string) => ({ name, kind: "workflow" }),
}));

const tree: PauseTree = {
  contexts: { tenant: DEFAULT_TENANT, execution: {} },
  ownerId: "owner-1",
  startedVersion: "1",
};
const LEAF = { rootExecutionId: "shop:7", executionId: "leaf-1", workflow: "leaf-workflow" };

/** The line from the root down: each execution, its workflow and version, its item, and the step that launched it. */
const lineOf = (pause: Partial<PauseRecord>) =>
  executionsFromRootOf(
    pauseFrameOf(root as never, { ...pauseOf("p-1"), ...pause }, tree).execution,
  ).map(({ executionId, workflow, itemIndex, parent }) => ({
    ...{ executionId, workflow: workflow.name, startedVersion: workflow.startedVersion, itemIndex },
    launchedBy: parent?.step.idempotencyKey,
  }));

const ROOT = {
  ...{ executionId: "shop:7", workflow: "root-workflow", startedVersion: "1" },
  ...{ itemIndex: undefined, launchedBy: undefined },
};

describe("the parents of a pause's frame", () => {
  it("each launching step gives its execution, visit and item, an id with a colon included", () => {
    const branchKeys = ["shop:7:middle-node:2:3", "middle-1:leaf-node:1", "leaf-1:ask:1"];

    expect(lineOf({ ...LEAF, branchKeys })).toEqual([
      ROOT,
      {
        ...{ executionId: "middle-1", workflow: "middle-workflow", startedVersion: "2" },
        ...{ itemIndex: 3, launchedBy: "shop:7:middle-node:2:3" },
      },
      {
        ...{ executionId: "leaf-1", workflow: "leaf-workflow", startedVersion: "2" },
        ...{ itemIndex: undefined, launchedBy: "middle-1:leaf-node:1" },
      },
    ]);
  });

  it("a root's own pause has no parent, whatever step asked", () => {
    const own = { rootExecutionId: "shop:7", executionId: "shop:7", workflow: "root-workflow" };

    expect(lineOf({ ...own, itemIndex: 4, branchKeys: ["shop:7:ask:1:4"] })).toEqual([ROOT]);
  });

  it.each([
    ["none", undefined],
    ["the waiting step's alone", ["leaf-1:ask:1"]],
    ["not from the root on", ["middle-1:leaf-node:1", "leaf-1:ask:1"]],
    ["one that is no key", ["shop", "leaf-1:ask:1"]],
    ["unreadable in the middle", ["shop:7:middle-node:1", "gone", "leaf-1:ask:1"]],
  ])("a record whose launching steps are %s: right under its root", (_what, branchKeys) => {
    expect(lineOf({ ...LEAF, branchKeys }).map((one) => [one.executionId, one.workflow])).toEqual([
      ["shop:7", "root-workflow"],
      ["leaf-1", "leaf-workflow"],
    ]);
  });

  it("a workflow a deploy no longer launches: the executions stay in their line", () => {
    const branchKeys = ["shop:7:gone-node:1", "middle-1:leaf-node:1", "leaf-1:ask:1"];

    expect(lineOf({ ...LEAF, branchKeys }).map((one) => [one.executionId, one.workflow])).toEqual([
      ["shop:7", "root-workflow"],
      // its own workflow is not known any more
      ["middle-1", "leaf-workflow"],
      ["leaf-1", "leaf-workflow"],
    ]);
  });
});
