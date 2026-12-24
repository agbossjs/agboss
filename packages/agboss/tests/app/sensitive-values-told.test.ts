/**
 * #1763 — a value a step was given in a `sensitive` field, in all that is told of the run: `result.record`, the history,
 * the spans and the log entries its actions, its tool and its undo write. What the project's code gets is the value.
 */
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Action,
  Agent,
  Application,
  ExecutionHistoryRepository,
  inline,
  PiiAction,
  StepLogger,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { problemOf } from "../../src/app/recover-root.js";
import type { Class } from "../../src/components/injection.js";
import {
  PlainTextDto,
  Text,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
} from "../../src/dto/index.js";
import { rememberQuoted } from "../../src/pii/known-records.js";
import { callTool, replyWith, TestModelProvider, testWith } from "../../src/testing/index.js";
import type { Turn } from "../../src/turns/index.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { asFixture } from "../helpers/as-fixture.js";
import { execute, onStart, toAction } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";

const CARD = "4111-1111-1111-1111";
const got: string[] = [];

class CardDto {
  @Text({ prompt: "text" })
  text!: string;

  @Text({ prompt: "card", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

/** Everything a step may write to its log about a card it was given, and what it throws. */
function told(log: StepLogger, card: CardDto): Error {
  got.push(card.cardNumber);
  log.info("told.key", "charging", { cardNumber: card.cardNumber, amount: 12 });
  log.info("told.dto", "charging", { request: card });
  log.info("told.error", "refused", { error: new Error(`refused ${card.cardNumber}`) });
  log.info("told.attribute-key", "refused", { [card.cardNumber]: 1 });
  log.info("told.text", `card ${card.cardNumber} refused`);
  return new Error(`refused ${card.cardNumber}`);
}

const doing = { timeout: seconds(5), input: { message: CardDto }, deps: [StepLogger] } as const;
const running = { ...doing, effect: "at-least-once", reason: "a test double" } as const;

@Action({ ...doing, effect: "idempotent", name: "release-action", description: "Its undo fails" })
class ReleaseAction {
  constructor(private readonly log: StepLogger) {}
  execute({ message }: { readonly message: CardDto }): Promise<void> {
    return Promise.reject(told(this.log, message));
  }
}

@Action({
  ...running,
  name: "book-action",
  description: "Books",
  compensateWith: ReleaseAction,
})
class BookAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({ ...running, name: "charge-action", description: "Fails", output: PlainTextDto })
class ChargeAction {
  constructor(private readonly log: StepLogger) {}
  execute({ message }: { readonly message: CardDto }): Promise<PlainTextDto> {
    return Promise.reject(told(this.log, message));
  }
}

@Action({ ...running, name: "excuse-action", description: "Says sorry", output: PlainTextDto })
class ExcuseAction {
  execute(): Promise<PlainTextDto> {
    return Promise.resolve({ text: "sorry" });
  }
}

@Tool({
  name: "look-up-card-tool",
  description: "Looks a card up",
  effect: "read-only",
  timeout: seconds(5),
  input: CardDto,
  output: PlainTextDto,
  deps: [StepLogger],
})
class LookUpCardTool {
  constructor(private readonly log: StepLogger) {}
  execute(card: CardDto): Promise<PlainTextDto> {
    return Promise.reject(told(this.log, card));
  }
}

const settings = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;
const startOf = (name: string, input: typeof CardDto | typeof PlainTextDto): Class => {
  @WorkflowStart({ name: `${name}-workflow-start`, description: name, input })
  class Start {}
  return Start;
};
const finishOf = (name: string): Class => {
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: name, output: PlainTextDto })
  class Finish {}
  return Finish;
};

const HandledStart = startOf("handled", CardDto);
const HandledFinish = finishOf("handled");
@Workflow({
  ...settings,
  name: "handled-workflow",
  flow: [
    onStart(HandledStart)
      .toAction(ChargeAction)
      .onError(Error, toAction(ExcuseAction).toFinish(HandledFinish))
      .toFinish(HandledFinish),
  ],
})
class HandledWorkflow {}

const UndoneStart = startOf("undone", CardDto);
@Workflow({
  ...settings,
  name: "undone-workflow",
  flow: [
    onStart(UndoneStart).toAction(BookAction).toAction(ChargeAction).toFinish(finishOf("undone")),
  ],
})
class UndoneWorkflow {}

const ParentStart = startOf("parent", CardDto);
@Workflow({
  ...settings,
  name: "parent-workflow",
  flow: [onStart(ParentStart).toWorkflow(UndoneWorkflow).toFinish(finishOf("parent"))],
})
class ParentWorkflow {}

@Agent({
  name: "clerk-agent",
  prompt: inline("Look cards up."),
  description: "Looks cards up",
  model: "local/llama",
  maxTokens: 100,
  temperature: 0,
  tools: [LookUpCardTool],
})
class ClerkAgent {}
@WorkflowStart({ name: "tool-workflow-start", description: "s", input: WorkflowStartTextDto })
class ToolStart {}
@WorkflowFinish({ name: "tool-workflow-finish", description: "f", output: WorkflowFinishTextDto })
class ToolFinish {}
@Workflow({
  ...settings,
  name: "tool-workflow",
  flow: [onStart(ToolStart).toAgent(ClerkAgent).toFinish(ToolFinish)],
})
class ToolWorkflow {}

/** A workflow with no such field, in an application where others have one. */
@Action({ ...running, name: "plain-action", description: "Fails", input: { note: PlainTextDto } })
class PlainAction {
  execute(): Promise<void> {
    return Promise.reject(new Error(`no order has card number ${CARD}`));
  }
}
const PlainStart = startOf("plain", PlainTextDto);
@Workflow({
  ...settings,
  name: "plain-workflow",
  flow: [onStart(PlainStart).toAction(PlainAction).toFinish(finishOf("plain"))],
})
class PlainWorkflow {}

@Application({
  name: "told-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [HandledWorkflow, UndoneWorkflow, ParentWorkflow, ToolWorkflow, PlainWorkflow],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class ToldApplication {}

const exporter = new InMemorySpanExporter();
const test = testWith(ToldApplication, {
  tracerProvider: new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
});

afterEach(() => {
  got.length = 0;
  exporter.reset();
  resetLogged();
});

const THREAD = { threadId: "t-told", includeRecord: true } as const;
const holds = (value: unknown): boolean => JSON.stringify(value).includes(CARD);
const spans = () =>
  exporter
    .getFinishedSpans()
    .map(({ name, attributes, events, status }) => ({ name, told: [attributes, events, status] }));

/** What a step wrote to its log, by the codes of `told`. */
const expectToldHidden = (): void => {
  const entries = logged.filter(({ code }) => code.startsWith("told."));
  expect(entries.filter(holds)).toEqual([]);
  expect(entries.slice(0, 5)).toMatchObject([
    { message: "charging", attributes: { cardNumber: "<card-number>", amount: 12 } },
    { message: "charging", attributes: { request: { text: "pay", cardNumber: "<card-number>" } } },
    { message: "refused", attributes: { error: { message: "refused <card-number>" } } },
    { message: "refused", attributes: { "<card-number>": 1 } },
    { message: "card <card-number> refused" },
  ]);
};

describe("#1763: a sensitive value a step was given", () => {
  for (const [whose, start, expected] of [
    [
      "a child's",
      ParentStart,
      ["@agboss/unwinding:child", "@agboss/child-failure:child", "@agboss/unwinding"],
    ],
    ["a root's", UndoneStart, ["@agboss/unwinding"]],
  ] as const)
    test(`${whose} failure and its undo: no key of the tree's store quotes it`, async ({ app }) => {
      await app.ready();
      const saved = vi.spyOn(app.resolve(ExecutionTreeRepository), "saveIfAbsentInTree");

      await expect(execute(app, start, { text: "pay", cardNumber: CARD }, THREAD)).rejects.toThrow(
        "An automatic undo failed",
      );

      const kept = saved.mock.calls.map(([, key, value]) => ({ key, value }));
      const keys = kept.map(({ key }) => key.replace(/:.*/, ":child"));
      expect(keys).toEqual(expect.arrayContaining([...expected]));
      expect(kept.filter(holds)).toEqual([]);
      const mark = kept.find(({ key }) => key.startsWith("@agboss/unwinding"));
      expect(JSON.stringify(mark)).toContain("refused <card-number>");
    });

  test("a handled failure that quotes it: hidden in the record, the history, the spans and the step's log", async ({
    app,
  }) => {
    const output = await execute(app, HandledStart, { text: "pay", cardNumber: CARD }, THREAD);
    const history = await app
      .resolve(ExecutionHistoryRepository)
      .findAllByTenantIdAndThreadId("default", THREAD.threadId);

    expect(got).toEqual([CARD]);
    for (const record of [output.record, history[0]]) {
      expect(record?.lastError?.cause?.message ?? record?.lastError?.message).toContain(
        "refused <card-number>",
      );
      expect(record?.actionCalls?.[0]?.error?.message).toContain("refused <card-number>");
      expect(holds(record?.steps)).toBe(false);
      expect(holds(record)).toBe(false);
    }
    expect(spans().filter(holds)).toEqual([]);
    expect(JSON.stringify(spans())).toContain("refused <card-number>");
    expectToldHidden();
    expect(logged.filter(holds)).toEqual([]);
  });

  test("a failing undo: hidden in its log, in the framework's, in the history and in the spans", async ({
    app,
  }) => {
    await expect(
      execute(app, UndoneStart, { text: "pay", cardNumber: CARD }, THREAD),
    ).rejects.toThrow();
    const history = await app
      .resolve(ExecutionHistoryRepository)
      .findAllByTenantIdAndThreadId("default", THREAD.threadId);

    expect(got).toEqual([CARD, CARD]);
    expect(history[0]?.compensations[0]?.error?.message).toBe("refused <card-number>");
    expect(holds(history)).toBe(false);
    expect(spans().filter(holds)).toEqual([]);
    expectToldHidden();
    expect(logged.filter(holds)).toEqual([]);
  });

  test("a tool's argument: hidden in what the tool logs and in every span and record", async ({
    app,
    mockModel,
  }) => {
    mockModel(ClerkAgent)
      .thenReturn(callTool(LookUpCardTool, { text: "pay", cardNumber: CARD }))
      .thenReturnAlways(replyWith("no such card"));
    const output = await execute(app, ToolStart, { text: "look it up" }, THREAD);

    expect(got).toEqual([CARD]);
    const history = await app
      .resolve(ExecutionHistoryRepository)
      .findAllByTenantIdAndThreadId("default", THREAD.threadId);
    expect(output.toolCalls[0]?.input).toEqual({ text: "pay", cardNumber: CARD });
    for (const record of [output.record, history[0]])
      expect(record?.toolCalls).toMatchObject([
        { input: { text: "pay", cardNumber: "<card-number>" } },
      ]);
    expect(holds(history)).toBe(false);
    expect(holds(output.record)).toBe(false);
    expect(spans().filter(holds)).toEqual([]);
    expectToldHidden();
  });

  test("a workflow outside the tree has no say: its error's text stays, whatever it is like", async ({
    app,
  }) => {
    await expect(execute(app, PlainStart, { text: "hello" }, THREAD)).rejects.toThrow();

    const failed = spans().filter(({ told: [, events] }) => JSON.stringify(events).includes(CARD));
    expect(failed.length).toBeGreaterThan(0);
  });

  it("the sweep's word about a root it could not continue says no more than the root's record", () => {
    const record = asFixture<Turn>({ id: "turn-1", runId: "run-1", tenantId: "default" });
    const error = new Error(`refused ${CARD}`);
    rememberQuoted(error, (value) => String(value).replace(CARD, "<card-number>"));

    expect(problemOf(record, error).text).toBe(
      "recovery of execution run-1 failed: refused <card-number>",
    );
  });
});
