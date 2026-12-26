/**
 * #1852 (M4): when an `Immediate` pause fences the holder's token while a step is still running,
 * the late write is stored on a fresh lease taken above the fence (`token > fencedThroughToken`)
 * if no other instance took it.
 */
import { afterEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  ExecutionContext,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { testWith, TestConcurrency } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

let stepStarted = false;
let stepSignal: AbortSignal | undefined;
let releaseStep: () => void = () => undefined;
let stepGate: Promise<void> = Promise.resolve();
let undoneCount = 0;

@Action({
  name: "m4-undo-action",
  description: "Undoes booking",
  effect: "idempotent",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
})
class UndoAction {
  execute(): Promise<void> {
    undoneCount += 1;
    return Promise.resolve();
  }
}

@Action({
  name: "m4-book-action",
  description: "Books late after Immediate pause",
  effect: "at-least-once",
  reason: "test",
  timeout: hours(2),
  input: { message: WorkflowStartTextDto },
  deps: [ExecutionContext],
  compensateWith: UndoAction,
})
class BookAction {
  constructor(private readonly ctx: ExecutionContext) {}
  async execute(): Promise<void> {
    stepSignal = this.ctx.signal;
    stepStarted = true;
    await stepGate;
  }
}

@WorkflowStart({
  name: "m4-start-workflow-start",
  description: "start",
  input: WorkflowStartTextDto,
})
class Start {}
@WorkflowFinish({
  name: "m4-finish-workflow-finish",
  description: "finish",
  output: WorkflowStartTextDto,
})
class Finish {}
@Workflow({
  name: "m4-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(Start).toAction(BookAction).toFinish(Finish)] as never,
})
class M4Workflow {}

function makeM4App(store: "memory" | "sqlite") {
  @Application({
    name: `m4-app-${store}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    ...(store === "sqlite"
      ? { storage: sqliteTestStorage({ pii: { secret: "M4_PII_SECRET" } }) }
      : {}),
    workflows: [M4Workflow],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(24) },
  })
  class M4AppApplication {}
  return M4AppApplication;
}

afterEach(() => {
  vi.restoreAllMocks();
  stepStarted = false;
  stepSignal = undefined;
  undoneCount = 0;
  releaseStep = () => undefined;
  stepGate = Promise.resolve();
});

for (const store of ["memory", "sqlite"] as const) {
  const pair = testWith(makeM4App(store), {
    storage: "listed",
    concurrency: TestConcurrency.Real,
    instances: 2,
  });

  describe(`#1852 (${store}): Immediate pause stores late write above the fence (M4)`, () => {
    pair(
      "takes a fresh lease above fencedThroughToken to store the late write, then second instance cancels and undoes it",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("two instances");
        await first.ready();
        await second.ready();

        const leases = first.resolve(ExecutionLeaseRepository);
        const renewSpy = vi.spyOn(leases, "renew");
        const acquireSpy = vi.spyOn(leases, "acquire");

        stepGate = new Promise<void>((resolve) => {
          releaseStep = resolve;
        });

        const run = execute(first, Start, { text: "m4" }, { threadId: "t-m4" });
        await until(() => stepStarted, "book step to start");

        await first.pause("t-m4", { mode: InterruptMode.Immediate });
        await until(() => stepSignal?.aborted === true, "step signal to abort");
        const fenceAfterPause = (
          await leases.pauseOf({ tenantId: "default", rootExecutionId: "execution-1" })
        ).fencedThroughToken;
        expect(fenceAfterPause).toBeGreaterThanOrEqual(1);

        const acquiresBeforeRelease = acquireSpy.mock.calls.length;
        const renewsBeforeRelease = renewSpy.mock.calls.length;
        releaseStep();
        const parked = await run;
        expect(parked.status).toBe("paused");
        expect(acquireSpy.mock.calls.length).toBeGreaterThan(acquiresBeforeRelease);
        expect(renewSpy.mock.calls.length).toBeGreaterThan(renewsBeforeRelease);

        await second.cancel("t-m4");
        for (let i = 0; i < 6; i += 1) await clock.advance(seconds(5));
        expect(undoneCount).toBe(1);
      },
    );
  });
}
