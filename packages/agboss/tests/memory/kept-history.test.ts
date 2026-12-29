/**
 * #1661: `@Memory({ keptHistory })` in a run: the size is that of what is stored after the compaction, a compaction never
 * passes a turn that has yet to answer, and two runs of one thread that compact at once leave one summary.
 */
import { describe, expect, vi } from "vitest";
import {
  Agent,
  Application,
  CompactionStrategy,
  ExecutionRecordRepository,
  Memory,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { storedSummaryBytes, storedTurnBytes, type PrunedTurns } from "../../src/turns/index.js";
import { replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { bytes, days, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";

@WorkflowStart({ name: "kept-workflow-start", description: "Said", input: WorkflowStartTextDto })
class KeptStart {}

@WorkflowFinish({
  name: "kept-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class KeptFinish {}

@Agent({
  name: "kept-agent",
  description: "Answers",
  prompt: inline("Answer."),
  model: "test/chat",
})
class KeptAgent {}

const MAX_SIZE = 3000;

@Memory({
  name: "kept-memory",
  description: "Two turns in full, the older ones summarised, three kilobytes in all",
  ttl: Ttl.Forever,
  uncompactedTurns: 2,
  turnsBetweenCompactions: 1,
  keptHistory: { maxSize: bytes(MAX_SIZE) },
  compaction: {
    strategy: CompactionStrategy.SummaryQueue,
    model: "test/compactor",
    summaryQueueLength: 2,
    summaryMaxTokens: 100,
  },
})
class KeptMemory {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "kept-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(KeptStart).toAgent(KeptAgent).toFinish(KeptFinish)],
  memory: KeptMemory,
})
class KeptWorkflow {}

@Application({
  name: "kept-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [KeptWorkflow],
  budgets: TEST_BUDGETS,
})
class KeptApplication {}

const test = testWith(KeptApplication);
const THREAD = "t-kept";

const say = (app: TestApp, text: string) => execute(app, KeptStart, { text }, { threadId: THREAD });

const stored = async (app: TestApp) => {
  const records = app.resolve(ExecutionRecordRepository);
  const turns = await records.lastTurns("default", THREAD, 100);
  const summaries = await records.latestSummaries("default", THREAD, "kept-memory", 100);
  return { records, turns, summaries };
};

const said = (task: string): string => /"text":"(\w+)/u.exec(task)?.[1] ?? "";

describe("#1661: @Memory({ keptHistory: { maxSize } }) beside a compaction", () => {
  test("a thread that never ends stays within the size: the summaries readers see and the newest turns", async ({
    app,
    mockModel,
  }) => {
    mockModel(KeptAgent).thenReturnAlways(replyWith("ok"));
    mockModel(KeptMemory).thenReturnAlways(replyWith("s".repeat(400)));
    await app.ready();
    const prune = vi.spyOn(app.resolve(ExecutionRecordRepository), "pruneThreadTurns");

    for (let turn = 1; turn <= 20; turn += 1)
      await say(app, `turn${String(turn)} ${"x".repeat(300)}`);

    const { turns, summaries } = await stored(app);
    expect(summaries).toHaveLength(2);
    // the last run began within the size; what it wrote since is its own turn
    const before = turns.slice(0, -1);
    const size =
      before.reduce((sum, turn) => sum + storedTurnBytes(turn), 0) +
      summaries.reduce((sum, summary) => sum + storedSummaryBytes(summary), 0);
    expect(size).toBeLessThanOrEqual(MAX_SIZE);
    expect(before.length).toBeGreaterThan(2);
    expect(said(turns.at(-1)?.task ?? "")).toBe("turn20");
    const pruned = await Promise.all(
      prune.mock.results.map(({ value }) => value as Promise<PrunedTurns>),
    );
    expect(pruned.some(({ removed }) => removed > 0)).toBe(true);
    expect(pruned.every(({ unsummarised }) => unsummarised === 0)).toBe(true);
  });

  test("a turn over the size alone is kept while it is the newest, and summarised before it goes", async ({
    app,
    mockModel,
  }) => {
    mockModel(KeptAgent).thenReturnAlways(replyWith("ok"));
    mockModel(KeptMemory).thenReturnAlways(replyWith("so far"));

    await say(app, `huge ${"x".repeat(2 * MAX_SIZE)}`);
    await say(app, "small");
    expect((await stored(app)).turns.map(({ task }) => said(task))).toEqual(["huge", "small"]);
    await say(app, "next");

    const { turns, summaries } = await stored(app);
    expect(turns.map(({ task }) => said(task))).toEqual(["small", "next"]);
    // within the window still, and compacted before it was removed
    expect(summaries.map(({ turns: covered }) => covered)).toEqual([1]);
  });
});

describe("#1661: a compaction beside other runs of the thread", () => {
  test("a run that ends after later turns is not lost: it is compacted once it has ended", async ({
    app,
    mockModel,
  }) => {
    mockModel(KeptAgent).thenReturnAlways(replyWith("ok"));
    mockModel(KeptMemory).thenReturnAlways(replyWith("so far"));
    await say(app, "one");
    const records = app.resolve(ExecutionRecordRepository);
    const late = await records.append({
      tenantId: "default",
      threadId: THREAD,
      runId: "late-run",
      workflow: "kept-workflow",
      task: 'start kept-workflow-start: {"text":"late"}',
      replyWith: "",
      status: ExecutionRecordStatus.Running,
      stopReason: "",
      route: [],
      steps: [],
      promptVersion: "",
      modelVersion: "",
      replayOf: null,
      configVersion: null,
      configHash: null,
      costUsd: usd(0),
    });

    for (const text of ["two", "three", "four", "five"]) await say(app, text);
    // the turn before it is summarised, the ones after it wait
    expect((await stored(app)).summaries.map(({ turns }) => turns)).toEqual([1]);

    await records.complete(late.id, {
      replyWith: "the late answer",
      status: ExecutionRecordStatus.Answered,
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0),
    });
    await say(app, "six");

    const compactions = mockModel(KeptMemory).requests;
    expect(compactions).toHaveLength(2);
    expect(JSON.stringify(compactions[1])).toContain("the late answer");
  });

  test("two runs at once summarise the same turns once, and neither fails", async ({
    app,
    mockModel,
  }) => {
    mockModel(KeptAgent).thenReturnAlways(replyWith("ok"));
    mockModel(KeptMemory).thenReturnAlways(replyWith("so far"));
    for (const text of ["one", "two", "three"]) await say(app, text);

    const results = await Promise.all([say(app, "four"), say(app, "five")]);

    expect(results.map(({ output }) => output)).toEqual([{ text: "ok" }, { text: "ok" }]);
    const { summaries } = await stored(app);
    expect(new Set(summaries.map(({ toTurnId }) => toTurnId)).size).toBe(summaries.length);
  });
});
