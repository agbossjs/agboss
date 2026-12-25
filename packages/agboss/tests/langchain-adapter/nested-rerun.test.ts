/**
 * #1852: on LangGraph 1.4.17 (floor), a nested graph invoked with `checkpoint_id: undefined` in
 * `configurable` (key present) skips `skipDoneTasks` and reruns already-finished parallel tasks
 * when resumed after a sibling crashes (e.g. parallel tools inside an agent loop).
 */
import { afterEach, describe, expect } from "vitest";
import {
  Agent,
  Application,
  ExecutionContext,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../src/index.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  ExecutionHistoryRepository,
  ExecutionHistoryStatus,
} from "../../src/infrastructure/execution-history.repository.js";
import {
  TestConcurrency,
  callTool,
  callTools,
  replyWith,
  testWith,
} from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

sqliteFilePerTest();

const runs: string[] = [];
const state = {
  crashOnce: true,
  secondStarted: undefined as (() => void) | undefined,
  firstDone: false,
  killSecond: undefined as (() => void) | undefined,
};

@Tool({
  name: "first-parallel-tool",
  description: "Completes before its sibling crashes",
  effect: "at-least-once",
  reason: "a test double",
  input: WorkflowStartTextDto,
  output: WorkflowStartTextDto,
})
class FirstParallelTool {
  execute(): Promise<WorkflowStartTextDto> {
    runs.push("first");
    state.firstDone = true;
    return Promise.resolve({ text: "first-ok" });
  }
}

@Tool({
  name: "second-parallel-tool",
  description: "Waits for first to finish, then crashes once",
  effect: "at-least-once",
  reason: "a test double",
  input: WorkflowStartTextDto,
  output: WorkflowStartTextDto,
  deps: [ExecutionContext],
})
class SecondParallelTool {
  constructor(private readonly executionContext: ExecutionContext) {}
  async execute(): Promise<WorkflowStartTextDto> {
    runs.push("second");
    await until(() => state.firstDone, "first tool to finish");
    if (state.crashOnce) {
      state.crashOnce = false;
      state.secondStarted?.();
      const { signal } = this.executionContext;
      await new Promise((_resolve, reject) => {
        state.killSecond = () => {
          reject(new Error("crash while parallel tools run"));
        };
        signal.addEventListener("abort", () => {
          reject(signal.reason as Error);
        });
      });
    }
    return { text: "second-ok" };
  }
}

@Agent({
  name: "parallel-tools-agent",
  description: "Calls two tools in parallel",
  prompt: inline("Call both tools."),
  model: "moonshotai/kimi-k2.6",
  tools: [FirstParallelTool, SecondParallelTool],
  input: { message: WorkflowStartTextDto },
  output: WorkflowStartTextDto,
})
class ParallelToolsAgent {}

@WorkflowStart({
  name: "parallel-tools-workflow-start",
  description: "start",
  input: WorkflowStartTextDto,
})
class ParallelStart {}

@WorkflowFinish({
  name: "parallel-tools-workflow-finish",
  description: "finish",
  output: WorkflowStartTextDto,
})
class ParallelFinish {}

@Workflow({
  name: "parallel-tools-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [onStart(ParallelStart).toAgent(ParallelToolsAgent).toFinish(ParallelFinish)],
})
class ParallelToolsWorkflow {}

@Application({
  name: "parallel-tools-app-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ pii: { secret: "PARALLEL_TOOLS_SECRET_0123456789" } }),
  workflows: [ParallelToolsWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(7) },
})
class ParallelToolsApplication {}

const test = testWith(ParallelToolsApplication, {
  storage: "listed",
  instances: 2,
  concurrency: TestConcurrency.Real,
});

afterEach(() => {
  runs.length = 0;
  state.crashOnce = true;
  state.secondStarted = undefined;
  state.firstDone = false;
  state.killSecond = undefined;
});

describe("#1852 nested rerun on crash while parallel tools run", () => {
  test("does not rerun a tool that already finished before its sibling crashed", async ({
    apps,
    clock,
    mockModel,
  }) => {
    const [first, second] = apps;
    if (first === undefined || second === undefined) throw new Error("two instances run");
    await first.ready();
    await second.ready();

    const script = mockModel(ParallelToolsAgent);
    script.respondWith(() =>
      script.requests.length === 1
        ? callTools(
            callTool(FirstParallelTool, { text: "1" }),
            callTool(SecondParallelTool, { text: "2" }),
          )
        : replyWith(WorkflowStartTextDto, { text: "done" }),
    );

    const finished = new Promise<void>((resolve) => {
      state.secondStarted = resolve;
    });
    const run = execute(first, ParallelStart, { text: "go" }, { threadId: "t-parallel-crash" });
    run.catch(() => undefined);
    await finished;

    // Close the first instance so recovery on the second instance resumes from the checkpoint.
    const closing = first.close({ timeout: seconds(1) });
    await clock.advance(seconds(1));
    await closing;
    state.killSecond?.();
    await run.catch(() => undefined);

    await until(async () => {
      await clock.advance(seconds(10));
      const [row] = await second
        .resolve(ExecutionHistoryRepository)
        .findAllByTenantIdAndThreadId("default", "t-parallel-crash");
      return (
        row?.status === ExecutionHistoryStatus.Finished ||
        row?.status === ExecutionHistoryStatus.Failed
      );
    }, "second instance to finish the recovered run");

    expect(runs.filter((name) => name === "first")).toHaveLength(1);
    expect(runs.filter((name) => name === "second")).toHaveLength(2);
  });
});
