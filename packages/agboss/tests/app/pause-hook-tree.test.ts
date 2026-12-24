/**
 * #1887: where the hook of a pause's channel or listener stands in the execution tree. The pause of a child was asked
 * under its parents, up to the root: the hook reads the same `executionContext.root`, `parent` and `depth` as the step
 * that asked.
 */
import { beforeEach, describe, expect } from "vitest";
import { Application } from "../../src/application/application.js";
import { ChannelListener, ChildPlacement, ExecutionContext, type Class } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { testWith } from "../../src/testing/index.js";
import { until } from "../channels/fixtures/pause-scripts.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import {
  NestedAskChannel,
  NestedDirectStart,
  NestedDirectWorkflow,
  NestedFarRootStart,
  NestedFarRootWorkflow,
  NestedLeafStart,
  NestedLeafWorkflow,
  NestedNearRootStart,
  NestedNearRootWorkflow,
  resetNested,
} from "./fixtures/nested-pauses.fixture.js";

/** One execution of the line from the hook's up to the root: its workflow, its id and the node that launched the one below. */
interface Level {
  readonly workflow: string;
  readonly executionId: string;
  readonly node: string;
}

interface Told {
  readonly hook: "opened" | "closed";
  readonly root: string;
  readonly depth: number;
  readonly line: readonly Level[];
}

const told: Told[] = [];
beforeEach(() => {
  told.length = 0;
  resetNested();
});

@ChannelListener({ name: "tree-pause-listener", deps: [ExecutionContext] })
class TreePauseListener {
  constructor(private readonly executionContext: ExecutionContext) {}

  onPauseOpened(): Promise<void> {
    return this.#tell("opened");
  }

  onPauseClosed(): Promise<void> {
    return this.#tell("closed");
  }

  #tell(hook: Told["hook"]): Promise<void> {
    const { root, depth } = this.executionContext;
    const line: Level[] = [];
    let at: ExecutionContext | undefined = this.executionContext;
    while (at !== undefined) {
      const { workflow, executionId, step } = at;
      line.push({ workflow: workflow.name, executionId, node: step.nodeId });
      at = at.parent;
    }
    told.push({ hook, root: root.executionId, depth, line });
    return Promise.resolve();
  }
}

const parts = (placement: ChildPlacement) => ({
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [
    NestedLeafWorkflow,
    NestedDirectWorkflow,
    NestedFarRootWorkflow,
    NestedNearRootWorkflow,
  ] as Class[],
  providers: [NestedAskChannel, TreePauseListener],
  budgets: TEST_BUDGETS,
  defaults: { workflows: { placement } },
});

@Application({ name: "tree-far-application", ...parts(ChildPlacement.AnyWorker) })
class TreeFarApplication {}

@Application({ name: "tree-near-application", ...parts(ChildPlacement.CurrentProcess) })
class TreeNearApplication {}

const LEAF = ["nested-leaf-workflow", "nested-first-external-task"];
const CASES: readonly (readonly [string, Class, readonly (readonly string[])[]])[] = [
  ["of a root", NestedLeafStart, [LEAF]],
  ["of a child", NestedDirectStart, [LEAF, ["nested-direct-workflow", "nested-leaf-workflow"]]],
  [
    "of a child's child, the middle one in its root's process",
    NestedNearRootStart,
    [
      LEAF,
      ["nested-near-workflow", "nested-leaf-workflow"],
      ["nested-near-root-workflow", "nested-near-workflow"],
    ],
  ],
  [
    "of a child's child, the middle one on any instance",
    NestedFarRootStart,
    [
      LEAF,
      ["nested-middle-workflow", "nested-leaf-workflow"],
      ["nested-far-root-workflow", "nested-middle-workflow"],
    ],
  ],
];

describe.each([
  ["in its parent's process", TreeNearApplication],
  ["on any instance", TreeFarApplication],
] as readonly (readonly [string, Class])[])("the hook of a pause, a child %s", (_name, app) => {
  const test = testWith(app);

  describe.each(CASES)("%s", (_what, start, line) => {
    const thread = { threadId: "tree-1" };

    test("stands where the step that asked does", async ({ app }) => {
      const { executionId } = await execute(app, start, { orderId: "o-1" }, thread);
      await until(() => told.length === 1);
      const [pause] = await app
        .resolve(PausedExecutionRepository)
        .findAllByTenantIdAndRootExecutionId("default", executionId);

      await app.cancel(thread.threadId);
      await until(() => told.length === 2);

      expect(told.map((one) => one.hook)).toEqual(["opened", "closed"]);
      for (const one of told) {
        expect(one.line.map(({ workflow, node }) => [workflow, node])).toEqual(line);
        expect(one.depth).toBe(line.length);
        expect(one.root).toBe(executionId);
        expect(one.line.at(-1)?.executionId).toBe(executionId);
        expect(one.line[0]?.executionId).toBe(pause?.executionId);
        expect(new Set(one.line.map((level) => level.executionId)).size).toBe(line.length);
      }
    });
  });
});
