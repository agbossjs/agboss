/**
 * #1661, review of `keptHistory`: whose limit counts (the workflow's own memory always, `NoMemory` only alone), a workflow no
 * model reads, a summary that takes the room of a turn it did not cover, the summaries of a memory no longer used, and a
 * turn finished beside a slow compaction.
 */
import { describe, expect, vi } from "vitest";
import {
  Action,
  Agent,
  Application,
  CompactionStrategy,
  ExecutionRecordRepository,
  KeptHistory,
  Memory,
  NoMemory,
  Ttl,
  TurnLimit,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  type CompactionInput,
} from "../../src/index.js";
import type { Class } from "../../src/components/injection.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import type { PrunedTurns } from "../../src/turns/index.js";
import { bytes, days, seconds, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";

const THREAD = "t-rules";

/** A promise and what resolves it. */
const signalOf = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

@WorkflowStart({ name: "rules-workflow-start", description: "Said", input: WorkflowStartTextDto })
class RulesStart {}

@WorkflowFinish({
  name: "rules-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class RulesFinish {}

@Action({
  name: "echo-action",
  description: "Says it back",
  effect: "read-only",
  timeout: seconds(5),
  input: { said: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
class EchoAction {
  execute({ said }: { said: WorkflowStartTextDto }): WorkflowFinishTextDto {
    return { text: said.text };
  }
}

const applicationOf = (workflow: Class): Class => {
  @Application({
    name: "rules-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [workflow],
    budgets: TEST_BUDGETS,
  })
  class RulesApplication {}
  return RulesApplication;
};

/** An application of one agent: the workflow's memory and the agent's own. */
const chatOf = (memory: Class | undefined, own?: Class) => {
  @Agent({
    name: "rules-agent",
    description: "Answers",
    prompt: inline("Answer."),
    model: "test/chat",
    ...(own === undefined ? {} : { memory: own }),
  })
  class RulesAgent {}

  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: "rules-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(RulesStart).toAgent(RulesAgent).toFinish(RulesFinish)],
    ...(memory === undefined ? {} : { memory }),
  })
  class RulesWorkflow {}
  return { agent: RulesAgent, test: testWith(applicationOf(RulesWorkflow)) };
};

const say = (app: TestApp, text: string) =>
  execute(app, RulesStart, { text }, { threadId: THREAD });

const said = async (app: TestApp): Promise<string[]> =>
  (await app.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 100)).map(
    ({ task }) => /turn\d+/u.exec(task)?.[0] ?? "",
  );

const turns = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, at) => `turn${String(from + at)}`);

/** Every prune's outcome from here on. */
const prunesOf = (app: TestApp): (() => Promise<PrunedTurns[]>) => {
  const spy = vi.spyOn(app.resolve(ExecutionRecordRepository), "pruneThreadTurns");
  return () => Promise.all(spy.mock.results.map(({ value }) => value as Promise<PrunedTurns>));
};

const windowOf = (
  name: string,
  keptHistory: KeptHistory.Unlimited | { maxTurns: number },
): Class => {
  @Memory({ name, description: "Two turns", ttl: days(30), uncompactedTurns: 2, keptHistory })
  class WindowMemory {}
  return WindowMemory;
};

const EVERY = windowOf("every-memory", KeptHistory.Unlimited);
const TWO = windowOf("two-memory", { maxTurns: 2 });
const THREE = windowOf("three-memory", { maxTurns: 3 });

describe("#1661: whose keptHistory counts", () => {
  // the last run's own turn comes on top of what is kept
  const cases: readonly [string, Class | undefined, Class | undefined, string[]][] = [
    ["the workflow keeps all, its agent has NoMemory", EVERY, NoMemory, turns(1, 6)],
    ["the workflow keeps all, its agent two turns", EVERY, TWO, turns(1, 6)],
    ["the workflow keeps three, its agent two", THREE, TWO, turns(3, 6)],
    ["the workflow keeps two, its agent three", TWO, THREE, turns(3, 6)],
    ["the workflow keeps two, its agent has NoMemory", TWO, NoMemory, turns(4, 6)],
    ["the workflow has none, its agent keeps two", undefined, TWO, turns(4, 6)],
    ["nothing but NoMemory", NoMemory, undefined, turns(5, 6)],
  ];
  for (const [name, memory, own, kept] of cases) {
    const { agent, test } = chatOf(memory, own);
    test(name, async ({ app, mockModel }) => {
      mockModel(agent).thenReturnAlways(replyWith("ok"));

      for (const text of turns(1, 6)) await say(app, text);

      expect(await said(app)).toEqual(kept);
    });
  }
});

describe("#1661: a workflow with a memory that no agent or model router reads", () => {
  @Workflow({
    name: "rules-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(RulesStart).toAction(EchoAction).toFinish(RulesFinish)],
    memory: TWO,
  })
  class ActionsWorkflow {}

  testWith(applicationOf(ActionsWorkflow))("is kept within its limit", async ({ app }) => {
    for (const text of turns(1, 6)) await say(app, text);

    // no model reads the thread, so its turns hold no start line (#1661 AC3): two kept, and the last run's own
    expect(await said(app)).toHaveLength(3);
  });
});

describe("#1661: a turn no summary covers", () => {
  for (const window of [TurnLimit.All, 5, 3] as const) {
    @Memory({
      name: "sum-memory",
      description: "Summaries as long as the turns",
      ttl: days(30),
      uncompactedTurns: window,
      keptHistory: { maxSize: bytes(3000) },
      compaction: {
        strategy: CompactionStrategy.SummaryQueue,
        model: "test/compactor",
        summaryQueueLength: 3,
        summaryMaxTokens: 400,
      },
    })
    class SumMemory {}
    const { agent, test } = chatOf(SumMemory);

    test(`is not removed though the new summary takes its room: a window of ${String(window)}`, async ({
      app,
      mockModel,
    }) => {
      mockModel(agent).thenReturnAlways(replyWith("ok"));
      mockModel(SumMemory).thenReturnAlways(replyWith("s".repeat(600)));
      await app.ready();
      const prunes = prunesOf(app);

      for (const text of turns(1, 14)) await say(app, `${text} ${"x".repeat(300)}`);

      const pruned = await prunes();
      expect(pruned.every(({ unsummarised }) => unsummarised === 0)).toBe(true);
      expect(pruned.some(({ removed }) => removed > 0)).toBe(true);
      // every turn is still there or was summarised
      const summarised = JSON.stringify(mockModel(SumMemory).requests);
      const kept = await said(app);
      expect(
        turns(1, 14).filter((one) => !kept.includes(one) && !summarised.includes(`${one} `)),
      ).toEqual([]);
      // what is over the limit waits for the next run only: it never piles up
      expect(kept.length).toBeLessThan(9);
    });
  }
});

describe("#1661: the summaries of a memory no longer used", () => {
  @Memory({
    name: "full-memory",
    description: "Two turns, three kilobytes",
    ttl: days(30),
    uncompactedTurns: 2,
    keptHistory: { maxSize: bytes(3000) },
  })
  class FullMemory {}
  const { agent, test } = chatOf(FullMemory);

  test("are removed, and take no room", async ({ app, mockModel }) => {
    mockModel(agent).thenReturnAlways(replyWith("ok"));
    await say(app, "turn1");
    const records = app.resolve(ExecutionRecordRepository);
    const [first] = await records.lastTurns("default", THREAD, 1);
    if (first === undefined) throw new Error("no turn");
    await records.addSummary({
      ...{
        tenantId: "default",
        threadId: THREAD,
        workflow: "rules-workflow",
        memory: "old-memory",
      },
      ...{ fromTurnId: first.id, toTurnId: first.id, turns: 1 },
      ...{ text: "o".repeat(4000), costUsd: usd(0) },
    });

    for (const text of turns(2, 5)) await say(app, text);

    expect(await said(app)).toEqual(turns(1, 5));
    expect(await records.summaryCount("default", THREAD, "old-memory")).toBe(0);
  });
});

describe("#1661: a slow compaction beside a quick run", () => {
  /** What `compact()` was given, and what its first call waits for. */
  const seen: string[] = [];
  const gate: { opened: Promise<void>; started: () => void } = {
    opened: Promise.resolve(),
    started: () => undefined,
  };

  @Memory({
    name: "code-memory",
    description: "Compacts in code",
    ttl: days(30),
    uncompactedTurns: 2,
    keptHistory: { maxTurns: 2 },
  })
  class CodeMemory {
    async compact({ turnsToCompact }: CompactionInput): Promise<readonly string[]> {
      const isFirst = seen.length === 0;
      seen.push(...(JSON.stringify(turnsToCompact).match(/turn\d+/gu) ?? []));
      gate.started();
      if (isFirst) await gate.opened;
      return ["so far"];
    }
  }
  const { agent, test } = chatOf(CodeMemory);

  test("removes no turn that neither of them summarised", async ({ app, mockModel }) => {
    mockModel(agent).thenReturnAlways(replyWith("ok"));
    await say(app, "turn1");
    await say(app, "turn2");
    seen.length = 0;
    const open = signalOf();
    const started = signalOf();
    Object.assign(gate, { opened: open.promise, started: started.resolve });
    await say(app, "turn3");
    const prunes = prunesOf(app);

    const slow = say(app, "turn4");
    await started.promise;
    await say(app, "turn5");
    open.resolve();
    await slow;

    const kept = await said(app);
    expect(turns(1, 5).filter((one) => !kept.includes(one) && !seen.includes(one))).toEqual([]);
    expect((await prunes()).every(({ unsummarised }) => unsummarised === 0)).toBe(true);
  });
});
