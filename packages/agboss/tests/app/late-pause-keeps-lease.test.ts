/**
 * #1852 (N1): when an `Immediate` pause fences the holder's token while a step still runs, the
 * pass's own `HeldLease` retakes a token above the fence in place so the tree stays leased
 * through `parkedAtRest`, record writes, and cleanup until the pass ends and releases it once.
 * A local child hitting an `Immediate` pause fence never touches or releases the root's lease.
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
import * as parkedOutput from "../../src/app/parked-output.js";
import { PassWait } from "../../src/run/pass-wait.js";
import { StepEntries } from "../../src/flow/runtime/step-entries.js";
import { systemClock } from "../../src/infrastructure/clock.js";
import type { MemorySaver, RunnableConfig } from "../../src/langchain-adapter/index.js";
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
  name: "lpk-undo-action",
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
  name: "lpk-book-action",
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
  name: "lpk-start-workflow-start",
  description: "start",
  input: WorkflowStartTextDto,
})
class Start {}
@WorkflowFinish({
  name: "lpk-finish-workflow-finish",
  description: "finish",
  output: WorkflowStartTextDto,
})
class Finish {}
@Workflow({
  name: "lpk-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(Start).toAction(BookAction).toFinish(Finish)] as never,
})
class LpkWorkflow {}

@Application({
  name: "lpk-app-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ pii: { secret: "LPK_PII_SECRET" } }),
  workflows: [LpkWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class LpkAppApplication {}

const pair = testWith(LpkAppApplication, {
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

describe("#1852 pass keeps its lease across Immediate pause retake (N1)", () => {
  pair(
    "second instance cannot acquire the lease while first instance executes parkedAtRest",
    async ({ apps }) => {
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances");
      await first.ready();
      await second.ready();

      const secondLeases = second.resolve(ExecutionLeaseRepository);
      const origParkedAtRest = parkedOutput.parkedAtRest;
      let secondAcquiredToken: number | undefined;

      vi.spyOn(parkedOutput, "parkedAtRest").mockImplementation(async (...args) => {
        const raced = await secondLeases.acquire("default", "execution-1", seconds(30));
        secondAcquiredToken = raced?.token;
        if (raced !== undefined) await secondLeases.release(raced);
        return origParkedAtRest(...args);
      });

      stepGate = new Promise<void>((resolve) => {
        releaseStep = resolve;
      });

      const run = execute(first, Start, { text: "lpk" }, { threadId: "t-lpk" });
      await until(() => stepStarted, "book step to start");
      await first.pause("t-lpk", { mode: InterruptMode.Immediate });
      await until(() => stepSignal?.aborted === true, "step signal to abort");
      releaseStep();

      const result = await run;
      expect(result.status).toBe("paused");
      expect(secondAcquiredToken).toBeUndefined();
    },
  );

  pair(
    "local child PassWait never calls root retakeAboveFence and follows H1 on pause fence",
    async () => {
      const retakeAboveFence = vi.fn(() => Promise.resolve({ ok: true as const }));
      const isPauseFenced = vi.fn(() => Promise.resolve(true));
      const onUnstored = vi.fn(() => Promise.resolve());
      const parent = new PassWait({
        tree: { tenantId: "default", rootExecutionId: "exec-1" },
        scopeKey: "scope-1",
        stepEntries: new StepEntries(),
        lease: {
          signal: new AbortController().signal,
          scopeKey: "scope-1",
          leaveToExpire: vi.fn(),
        },
        clock: systemClock,
        timeout: seconds(10),
        interruption: new AbortController().signal,
        log: undefined,
        onUnstored,
        isPauseFenced,
        retakeAboveFence,
      });
      const child = parent.forChild("child-1");
      child.capture({
        graph: { nodes: { "child-step": { writers: [{ invoke: () => Promise.resolve() }] } } },
        saver: {
          putWrites: () =>
            Promise.reject(Object.assign(new Error("fenced"), { code: "execution.paused.fenced" })),
        } as never,
        nodeName: "child-step",
        update: {},
        config: {
          configurable: {
            thread_id: "exec-1/child/child-1",
            checkpoint_ns: "child-step:1|task",
            checkpoint_id: "cp-1",
            __pregel_task_id: "task-1",
            __pregel_send: () => undefined,
          },
        } as RunnableConfig,
      });

      await expect(child.settle()).rejects.toThrow("child-step");
      expect(retakeAboveFence).not.toHaveBeenCalled();
      expect(isPauseFenced).not.toHaveBeenCalled();
      expect(onUnstored).toHaveBeenCalledTimes(1);
      expect(parent.hasUnstored).toBe(true);
    },
  );
});
