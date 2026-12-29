/**
 * #1661 AC3: a workflow with no `@Memory` writes no start DTO into `Turn.task` (a descriptor under 256 bytes: nothing
 * reads it), and a thread that ticks every minute keeps a sliding window of finished Turns while it never goes idle.
 */
import { describe, expect } from "vitest";
import {
  Agent,
  Application,
  Memory,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";

@WorkflowStart({ name: "tick-workflow-start", description: "A bar", input: WorkflowStartTextDto })
class TickStart {}

@WorkflowFinish({
  name: "tick-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class TickFinish {}

@Agent({
  name: "tick-agent",
  description: "Answers",
  prompt: inline("Answer."),
  model: "test/chat",
})
class TickAgent {}

@Memory({
  name: "ticker-memory",
  description: "The last 2 bars in full; at most 4 turns kept",
  ttl: Ttl.Forever,
  uncompactedTurns: 2,
  keptHistory: { maxTurns: 4 },
})
class TickerMemory {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "stateless-tick-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(TickStart).toAgent(TickAgent).toFinish(TickFinish)],
})
class StatelessTickWorkflow {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "stateful-tick-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(TickStart).toAgent(TickAgent).toFinish(TickFinish)],
  memory: TickerMemory,
})
class StatefulTickWorkflow {}

const applicationOf = (workflow: typeof StatelessTickWorkflow, name: string) => {
  @Application({
    name,
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [workflow],
    budgets: TEST_BUDGETS,
  })
  class TickApplication {}
  return TickApplication;
};

/** A start DTO of about a megabyte: the ten thousand bars of a week. */
const MEGABYTE = "x".repeat(1_000_000);

describe("#1661 AC3: a stateless workflow's Turn.task", () => {
  const test = testWith(applicationOf(StatelessTickWorkflow, "stateless-tick-application"));

  test("AC3: is a descriptor under 256 bytes, never the megabyte of its start DTO", async ({
    app,
    mockModel,
  }) => {
    mockModel(TickAgent).thenReturnAlways(replyWith("ok"));

    const result = await execute(app, TickStart, { text: MEGABYTE }, { threadId: "BTCUSDT" });

    const [turn] = await app.resolve(ExecutionRecordRepository).lastTurns("default", "BTCUSDT", 1);
    expect(turn?.task).toBe("start tick-workflow-start [stateless]");
    expect(Buffer.byteLength(turn?.task ?? "")).toBeLessThan(256);
    // the run's own output is whole: only the stored line is short
    expect(result.output).toEqual({ text: "ok" });
  });
});

describe("#1661 AC3: a stateful workflow's Turn.task", () => {
  const test = testWith(applicationOf(StatefulTickWorkflow, "stateful-tick-application"));

  test("AC3: stays the start line a memory reads", async ({ app, mockModel }) => {
    mockModel(TickAgent).thenReturnAlways(replyWith("ok"));

    await execute(app, TickStart, { text: "bar 1" }, { threadId: "ETHUSDT" });

    const [turn] = await app.resolve(ExecutionRecordRepository).lastTurns("default", "ETHUSDT", 1);
    expect(turn?.task).toBe('start tick-workflow-start: {"text":"bar 1"}');
  });

  test("AC3: a thread that never goes idle keeps at most keptHistory.maxTurns finished Turns, and the newest ones", async ({
    app,
    mockModel,
  }) => {
    mockModel(TickAgent).thenReturnAlways(replyWith("ok"));

    for (let bar = 1; bar <= 12; bar += 1)
      await execute(app, TickStart, { text: `bar ${String(bar)}` }, { threadId: "BTCUSDT" });
    const records = app.resolve(ExecutionRecordRepository);

    const kept = await records.lastTurns("default", "BTCUSDT", 100);
    // four kept before the last run began, and the last run's own
    expect(kept).toHaveLength(5);
    expect(kept.map(({ task }) => task)).toEqual(
      [8, 9, 10, 11, 12].map((bar) => `start tick-workflow-start: {"text":"bar ${String(bar)}"}`),
    );
  });
});
