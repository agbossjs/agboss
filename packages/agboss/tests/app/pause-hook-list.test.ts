/**
 * #1887: the hook of a pause in a child launched per item of a list, two levels under the root: it reads the same line of
 * executions — each one's item, and the step of its parent that launched it, its idempotency key included — as the steps of
 * the child itself.
 */
import { beforeEach, describe, expect } from "vitest";
import { Application } from "../../src/application/application.js";
import { ChannelListener, ChildPlacement, ExecutionContext, type Class } from "../../src/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { testWith } from "../../src/testing/index.js";
import { until } from "../channels/fixtures/pause-scripts.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { MapRootStart, MapRootWorkflow } from "./fixtures/nested-map.fixture.js";
import {
  nested,
  placesOf,
  resetNested,
  type NestedPlace,
} from "./fixtures/nested-pauses.fixture.js";

const opened: (readonly NestedPlace[])[] = [];
beforeEach(() => {
  opened.length = 0;
  resetNested();
});

@ChannelListener({ name: "list-pause-listener", deps: [ExecutionContext] })
class ListPauseListener {
  constructor(private readonly executionContext: ExecutionContext) {}

  onPauseOpened(): Promise<void> {
    opened.push(placesOf(this.executionContext));
    return Promise.resolve();
  }
}

const parts = (placement: ChildPlacement) => ({
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [MapRootWorkflow],
  providers: [ListPauseListener],
  budgets: TEST_BUDGETS,
  defaults: { workflows: { placement } },
});

@Application({ name: "list-far-application", ...parts(ChildPlacement.AnyWorker) })
class ListFarApplication {}

@Application({ name: "list-near-application", ...parts(ChildPlacement.CurrentProcess) })
class ListNearApplication {}

const byItem = (lines: readonly (readonly NestedPlace[])[]) =>
  [...lines].sort((one, other) => (one[0]?.itemIndex ?? -1) - (other[0]?.itemIndex ?? -1));

describe.each([
  ["in its parent's process", ListNearApplication],
  ["on any instance", ListFarApplication],
] as readonly (readonly [string, Class])[])("a child per item, %s", (_name, app) => {
  testWith(app)("its hook stands where its steps do", async ({ app }) => {
    const { executionId } = await execute(app, MapRootStart, { orderId: "o-1" });
    await until(() => opened.length === 2);

    const [first, second] = byItem(opened);
    expect([first?.[0]?.itemIndex, second?.[0]?.itemIndex]).toEqual([0, 1]);
    expect([first?.length, first?.at(-1)?.executionId]).toEqual([3, executionId]);
    expect(byItem(opened)).toEqual(byItem(nested.places));
  });
});
