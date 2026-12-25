/**
 * #1852 (H3 & M1): held-stop is checked before EACH entry's undo. Once `app.stop` is accepted on
 * a held tree mid-undo, remaining entries are NOT undone and are instead named in the execution's
 * compensation records with `execution.hold-undo-blocked`.
 */
import { afterEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  ExecutionHistoryRepository,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { testWith, TestConcurrency } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

const undone: string[] = [];
let onUndoSecond: (() => Promise<void>) | undefined;

@Action({
  name: "hsu-undo-first-action",
  description: "Undoes first",
  effect: "idempotent",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
})
class UndoFirst {
  execute(): Promise<void> {
    undone.push("first");
    return Promise.resolve();
  }
}

@Action({
  name: "hsu-undo-second-action",
  description: "Undoes second",
  effect: "idempotent",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
})
class UndoSecond {
  async execute(): Promise<void> {
    undone.push("second");
    await onUndoSecond?.();
  }
}

@Action({
  name: "hsu-book-first-action",
  description: "Books first",
  effect: "at-least-once",
  reason: "test",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
  compensateWith: UndoFirst,
})
class BookFirst {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  name: "hsu-book-second-action",
  description: "Books second",
  effect: "at-least-once",
  reason: "test",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
  compensateWith: UndoSecond,
})
class BookSecond {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  name: "hsu-fail-action",
  description: "Triggers undo",
  effect: "read-only",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
})
class FailAction {
  execute(): Promise<void> {
    return Promise.reject(new Error("boom"));
  }
}

@WorkflowStart({
  name: "hsu-start-workflow-start",
  description: "start",
  input: WorkflowStartTextDto,
})
class Start {}
@WorkflowFinish({
  name: "hsu-finish-workflow-finish",
  description: "finish",
  output: WorkflowStartTextDto,
})
class Finish {}
@Workflow({
  name: "hsu-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(Start).toAction(BookFirst).toAction(BookSecond).toAction(FailAction).toFinish(Finish),
  ] as never,
})
class HsuWorkflow {}

@Application({
  name: "hsu-app-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ pii: { secret: "HSU_PII_SECRET" } }),
  workflows: [HsuWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class HsuAppApplication {}

const test = testWith(HsuAppApplication, {
  storage: "listed",
  concurrency: TestConcurrency.Real,
});

afterEach(() => {
  vi.restoreAllMocks();
  undone.length = 0;
  onUndoSecond = undefined;
});

describe("#1852 held-stop re-checked before each entry's undo (H3/M1)", () => {
  test("stops undoing remaining entries and names them when app.stop is accepted mid-undo on a held tree", async ({
    app,
  }) => {
    const { ExecutionLeaseRepository } =
      await import("../../src/infrastructure/execution-lease.repository.js");
    const { HoldReason } = await import("../../src/infrastructure/execution-hold.js");
    const { ExecutionTreeRepository } =
      await import("../../src/infrastructure/execution-tree.repository.js");
    const { HELD_STOP_KEY } = await import("../../src/app/interrupt-requests.js");

    onUndoSecond = async () => {
      const leases = app.resolve(ExecutionLeaseRepository);
      const trees = app.resolve(ExecutionTreeRepository);
      const tree = { tenantId: "default", rootExecutionId: "execution-1" };
      await leases.raiseFrameworkHold(tree, {
        reason: HoldReason.EffectOutcomeUnknown,
        heldByBuildId: "test",
      });
      await app.stop("t-hsu");
      expect(await trees.findByIdInTree(tree, HELD_STOP_KEY)).toBeDefined();
    };

    await execute(app, Start, { text: "x" }, { threadId: "t-hsu" }).catch(() => undefined);

    expect(undone).toEqual(["second"]);
    const history = await app
      .resolve(ExecutionHistoryRepository)
      .findAllByExecutionId("execution-1");
    expect(history[0]?.compensations).toBeDefined();
    const skipped = history[0]?.compensations.find(
      (c) => c.compensated.component.name === "hsu-book-first-action",
    );
    expect(skipped?.status).toBe("failed");
    expect(skipped?.error?.code).toBe("execution.hold-undo-blocked");
  });
});
