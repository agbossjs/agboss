/**
 * #1852 (N2): storing a late write above an `Immediate` pause fence uses the exact same saver
 * chain (`SettledSpendCheckpointSaver` -> `LeasedCheckpointSaver`) as every other write, with
 * only the token inside the pass's `HeldLease` swapped. If another instance takes the lease in
 * the gap, the pass throws `ExecutionLeaseLostError` and leaves the history `running`.
 */
import { afterEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  ExecutionContext,
  ExecutionHistoryRepository,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { SettledSpendCheckpointSaver } from "../../src/app/settled-spend-checkpointer.js";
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

@Action({
  name: "lps-undo-action",
  description: "Undoes booking",
  effect: "idempotent",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
})
class UndoAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  name: "lps-book-action",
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
  name: "lps-start-workflow-start",
  description: "start",
  input: WorkflowStartTextDto,
})
class Start {}
@WorkflowFinish({
  name: "lps-finish-workflow-finish",
  description: "finish",
  output: WorkflowStartTextDto,
})
class Finish {}
@Workflow({
  name: "lps-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(Start).toAction(BookAction).toFinish(Finish)] as never,
})
class LpsWorkflow {}

@Application({
  name: "lps-app-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ pii: { secret: "LPS_PII_SECRET" } }),
  workflows: [LpsWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class LpsAppApplication {}

const pair = testWith(LpsAppApplication, {
  storage: "listed",
  concurrency: TestConcurrency.Real,
  instances: 2,
});

afterEach(() => {
  vi.restoreAllMocks();
  stepStarted = false;
  stepSignal = undefined;
  releaseStep = () => undefined;
  stepGate = Promise.resolve();
});

describe("#1852 above-fence late write uses same saver chain (N2)", () => {
  pair(
    "taken-by-other hands over with ExecutionLeaseLostError and leaves history running",
    async ({ apps }) => {
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances");
      await first.ready();
      await second.ready();

      const firstLeases = first.resolve(ExecutionLeaseRepository);
      const secondLeases = second.resolve(ExecutionLeaseRepository);
      const origAcquire = firstLeases.acquire.bind(firstLeases);
      let acquireCalls = 0;
      let intercepted = false;

      vi.spyOn(firstLeases, "acquire").mockImplementation(async (...args) => {
        if (args[1] === "execution-1") acquireCalls += 1;
        if (acquireCalls === 2 && !intercepted && args[1] === "execution-1") {
          intercepted = true;
          const stolen = await secondLeases.acquire("default", "execution-1", seconds(30));
          if (stolen !== undefined) return undefined;
        }
        return origAcquire(...args);
      });

      stepGate = new Promise<void>((resolve) => {
        releaseStep = resolve;
      });

      const run = execute(first, Start, { text: "lps" }, { threadId: "t-lps" });
      await until(() => stepStarted, "book step to start");
      await first.pause("t-lps", { mode: InterruptMode.Immediate });
      await until(() => stepSignal?.aborted === true, "step signal to abort");
      releaseStep();

      let thrown: unknown;
      try {
        await run;
      } catch (err) {
        thrown = err;
      }

      const [history] = await second
        .resolve(ExecutionHistoryRepository)
        .findAllByExecutionId("execution-1");

      expect({
        intercepted,
        thrownName: thrown instanceof Error ? thrown.name : String(thrown),
        historyStatus: history?.status,
      }).toEqual({
        intercepted: true,
        thrownName: "ExecutionLeaseLostError",
        historyStatus: "running",
      });
    },
  );

  pair("above-fence late write invokes SettledSpendCheckpointSaver.putWrites", async ({ apps }) => {
    const [first] = apps;
    if (first === undefined) throw new Error("instance");
    await first.ready();

    const origPutWrites = Object.getOwnPropertyDescriptor(
      SettledSpendCheckpointSaver.prototype,
      "putWrites",
    )?.value as SettledSpendCheckpointSaver["putWrites"];
    const settledSpy = vi.spyOn(SettledSpendCheckpointSaver.prototype, "putWrites");
    let sawLateWriteAfterPause = false;
    let pauseAborted = false;
    settledSpy.mockImplementation(function (
      this: SettledSpendCheckpointSaver,
      ...args: Parameters<SettledSpendCheckpointSaver["putWrites"]>
    ) {
      if (pauseAborted) sawLateWriteAfterPause = true;
      return origPutWrites.apply(this, args);
    });

    stepGate = new Promise<void>((resolve) => {
      releaseStep = resolve;
    });

    const run = execute(first, Start, { text: "lps2" }, { threadId: "t-lps2" });
    await until(() => stepStarted, "book step to start");
    await first.pause("t-lps2", { mode: InterruptMode.Immediate });
    await until(() => stepSignal?.aborted === true, "step signal to abort");
    pauseAborted = true;
    releaseStep();

    const result = await run;
    expect(result.status).toBe("paused");
    expect(sawLateWriteAfterPause).toBe(true);
  });
});
