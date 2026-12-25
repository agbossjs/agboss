/**
 * #1850 — `visitsLeftOpen` treats `isUndoable: undefined` (a row shape from 0.1.3) as undoable,
 * and every visit of an undoable action (root, in-process child, remote child, branch) opens with
 * `isUndoable: true`.
 */
import { describe, expect, it, vi } from "vitest";
import {
  Action,
  Application,
  ChildPlacement,
  Idempotency,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
} from "../../src/index.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { assertNoneOwed } from "../../src/app/compensation/root-losses.js";
import type { TreeUndoSites } from "../../src/app/compensation/tree-undo-sites.js";
import { StepEntries } from "../../src/flow/runtime/step-entries.js";
import { unknownEffectsOf } from "../../src/flow/runtime/compensation/unknown-effects.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import { testWith, VirtualClock } from "../../src/testing/index.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { asFixture } from "../helpers/as-fixture.js";
import { execute, onStart, toAction } from "../helpers/flow.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" };

const makeFrame = (executionId: string, nodeId: string, visitNumber: number) =>
  asFixture<Parameters<StepEntries["enter"]>[0]>({
    execution: {
      tenant: { tenantId: "default" },
      executionId,
      root: { executionId: "root-1" },
    },
    step: { nodeId, visitNumber },
  });

describe("#1850: visitsLeftOpen with isUndoable undefined (0.1.3 row)", () => {
  it("waits for a visit with isUndoable undefined and holds for its pending call", async () => {
    const stepEntries = new StepEntries();
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const clock = new VirtualClock();
    const frame = makeFrame("root-1", "charge-action", 1);
    const leave = stepEntries.visits.enter(frame);
    const [opened] = stepEntries.visits.openOf(TREE);
    expect(opened?.isUndoable).toBeUndefined();

    const outboundCalls = {
      findAllByTenantIdAndRootExecutionId: () =>
        Promise.resolve([
          {
            tenantId: "default",
            rootExecutionId: "root-1",
            executionId: "root-1",
            name: "charge",
            idempotencyKey: "call-1",
            status: OutboundCallStatus.Pending,
            step: { nodeId: "charge-action", visitNumber: 1 },
          },
        ]),
    };
    const sites = asFixture<TreeUndoSites>({
      deps: {
        config: { name: "order-workflow" },
        clock,
        stepEntries,
        compensation: { trees, outboundCalls, timeout: seconds(1) },
        remoteChildren: {
          settled: async () => (await unknownEffectsOf({ trees, tree: TREE })).effects,
        },
      },
      state: { runId: "root-1", tenantId: "default", threadId: "t-1" },
    });

    const settled = assertNoneOwed(sites, { tree: TREE, isCancelled: true } as never, []).then(
      () => undefined,
      (error: unknown) => error,
    );
    await clock.advance(seconds(2));
    expect(await settled).toMatchObject({
      actions: ["charge"],
      areCalls: true,
    });
    leave();
  });
});

class SeenDto {
  @Text({ prompt: "id" }) id!: string;
}

const seenFlags = new Map<string, boolean | undefined>();

const actBase = {
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "no-op test action",
} as const;

@Action({
  timeout: seconds(30),
  effect: "idempotent",
  deps: [Idempotency],
  name: "visit-undo-action",
  description: "Undoes",
  input: { s: SeenDto },
})
class VisitUndo {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  ...actBase,
  name: "visit-pay-action",
  description: "Pays",
  input: { message: WorkflowStartTextDto },
  output: SeenDto,
  compensateWith: VisitUndo,
})
class VisitPay {
  execute(): Promise<SeenDto> {
    return Promise.resolve(Object.assign(new SeenDto(), { id: "ok" }));
  }
}

@Action({
  ...actBase,
  name: "visit-branch-pay-action",
  description: "Pays in branch",
  input: { message: WorkflowStartTextDto },
  output: SeenDto,
  compensateWith: VisitUndo,
})
class VisitBranchPay {
  execute(): Promise<SeenDto> {
    return Promise.resolve(Object.assign(new SeenDto(), { id: "branch" }));
  }
}

@Action({
  ...actBase,
  name: "visit-plain-action",
  description: "Plain",
  input: { message: WorkflowStartTextDto },
  output: SeenDto,
})
class VisitPlain {
  execute(): Promise<SeenDto> {
    return Promise.resolve(Object.assign(new SeenDto(), { id: "plain" }));
  }
}

@Action({
  ...actBase,
  name: "visit-consume-action",
  description: "Consumes",
  input: { s: SeenDto },
})
class VisitConsume {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  ...actBase,
  name: "visit-join-action",
  description: "Join",
  input: { items: listOf(SeenDto) },
})
class VisitJoin {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

const wfBase = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@WorkflowStart({
  name: "visit-local-child-workflow-start",
  description: "s",
  input: WorkflowStartTextDto,
})
class LocalStart {}
@WorkflowFinish({
  name: "visit-local-child-workflow-finish",
  description: "f",
  output: WorkflowStartTextDto,
})
class LocalFinish {}
@Workflow({
  ...wfBase,
  name: "visit-local-child-workflow",
  placement: ChildPlacement.CurrentProcess,
  flow: [onStart(LocalStart).toAction(VisitPay).toAction(VisitConsume).toFinish(LocalFinish)],
})
class LocalChild {}

@WorkflowStart({
  name: "visit-remote-child-workflow-start",
  description: "s",
  input: WorkflowStartTextDto,
})
class RemoteStart {}
@WorkflowFinish({
  name: "visit-remote-child-workflow-finish",
  description: "f",
  output: WorkflowStartTextDto,
})
class RemoteFinish {}
@Workflow({
  ...wfBase,
  name: "visit-remote-child-workflow",
  placement: ChildPlacement.AnyWorker,
  flow: [onStart(RemoteStart).toAction(VisitPay).toAction(VisitConsume).toFinish(RemoteFinish)],
})
class RemoteChild {}

@WorkflowStart({ name: "visit-root-workflow-start", description: "s", input: WorkflowStartTextDto })
class VisitRootStart {}
@WorkflowFinish({
  name: "visit-root-workflow-finish",
  description: "f",
  output: WorkflowStartTextDto,
})
class VisitRootFinish {}
@Workflow({
  ...wfBase,
  name: "visit-root-workflow",
  flow: [
    onStart(VisitRootStart)
      .toAction(VisitPay)
      .toAction(VisitConsume)
      .inParallel([toAction(VisitPlain), toAction(VisitBranchPay)])
      .join()
      .toAction(VisitJoin)
      .toWorkflow(LocalChild)
      .toWorkflow(RemoteChild)
      .toFinish(VisitRootFinish),
  ],
})
class VisitRoot {}

@Application({
  name: "visit-undoable-application",
  version: "1.0.0",
  workflows: [VisitRoot],
  budgets: TEST_BUDGETS,
})
class VisitUndoableApplication {}

describe("#1850: every undoable visit opens with isUndoable true", () => {
  const test = testWith(VisitUndoableApplication, { storage: "listed" });
  test("root, branch, in-process child and remote child undoable actions carry isUndoable true", async ({
    app,
  }) => {
    seenFlags.clear();
    const proto = StepEntries.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, "enter")?.value as StepEntries["enter"];
    const spy = vi.spyOn(proto, "enter").mockImplementation(function (
      this: StepEntries,
      frame,
      known,
    ) {
      seenFlags.set(`${frame.execution.workflow.name}:${frame.step.nodeId}`, known?.isUndoable);
      return Reflect.apply<StepEntries, Parameters<StepEntries["enter"]>, () => void>(
        original,
        this,
        [frame, known],
      );
    });
    try {
      await execute(app, VisitRootStart, { text: "go" }, { threadId: "t-visit-flags" });
    } finally {
      spy.mockRestore();
    }

    expect(seenFlags.get("visit-root-workflow:visit-pay-action")).toBe(true);
    expect(seenFlags.get("visit-root-workflow:visit-branch-pay-action")).toBe(true);
    expect(seenFlags.get("visit-local-child-workflow:visit-pay-action")).toBe(true);
    expect(seenFlags.get("visit-remote-child-workflow:visit-pay-action")).toBe(true);
    expect(seenFlags.get("visit-root-workflow:visit-plain-action")).toBe(false);
  });
});
