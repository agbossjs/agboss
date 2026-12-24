/**
 * #1774 (spec answer on the detection model): a value the model names that the text does not hold is asked for once more — of the same
 * model, metered as the first question —, and only then refuses the call. Neither question leaves a value in a log, a span or an error.
 */
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { withPartialSpend } from "../../src/models/transport/stream-partial.js";
import type { SpanEmitter, SpanUsage } from "../../src/tracing/internal-spans.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { PII_KEY_VARIABLE } from "./pii.fixture.js";
import { BudgetScope, ExecutionStatus, PiiKind } from "../../src/index.js";
import { usd } from "../../src/units/index.js";
import { LimitError, PiiError } from "../../src/core/error-families/limit-errors.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { runInFrame, type FrameServices } from "../../src/flow/context/frame.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import type { BaseMessage } from "../../src/langchain-adapter/messages.js";
import type { ExecutionStreamEvent } from "../../src/run/types.js";
import { modelDetectionOf } from "../../src/pii/detectors/model.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import {
  failWith,
  replyWith,
  routeTo,
  testWith,
  type ScriptedTurn,
} from "../../src/testing/index.js";
import { ModelFailure } from "../../src/models/model-failure.js";
import { unitChatSettings } from "../../src/testing/units/unit-models.js";
import { FakeListChatModel } from "../../src/langchain-adapter/testing.js";
import { execute } from "../helpers/flow.js";
import { testFrame } from "../helpers/frame.js";
import { requestText } from "./boundary.helpers.js";
import {
  DeskAgent,
  DeskRouter,
  DeskStart,
  NamesPiiPolicy,
  SensitiveApplication,
  SensitiveWorkflow,
  ShopExecutionContext,
} from "./sensitive.fixture.js";

const TEXT = "Dana Cohen, 12 Main St, asks for a refund";
const settings = {
  ...unitChatSettings("acme/detector"),
  price: { inputPerMillion: usd(1), outputPerMillion: usd(2) },
};
const found = (...texts: string[]): string =>
  JSON.stringify({ found: texts.map((text) => ({ kind: "person-name", text })) });

/** A detection whose model answers `turns` one after the other (an error is thrown), and what it was sent. */
function detectionOf(...turns: readonly (string | Error)[]) {
  const asked: BaseMessage[][] = [];
  const said: string[] = [];
  const log: FrameworkLog = {
    info: (...args) => said.push(JSON.stringify(args)),
    warn: (...args) => said.push(JSON.stringify(args)),
    error: (...args) => said.push(JSON.stringify(args)),
  };
  class Scripted extends FakeListChatModel {
    override async _generate(...args: Parameters<FakeListChatModel["_generate"]>) {
      const [messages] = args;
      const turn = turns[asked.length];
      asked.push(messages);
      if (turn === undefined) throw new Error("asked once too often");
      if (turn instanceof Error) throw turn;
      this.responses = [turn];
      this.i = 0;
      return super._generate(...args);
    }
  }
  const model = new Scripted({ responses: [""] });
  return { detect: modelDetectionOf("names-pii-policy", { model, settings }, log), asked, said };
}

/** Runs `work` in a step's frame with a budget that has room or not, and keeps what was reported to it. */
async function inStep<TResult>(
  work: () => Promise<TResult>,
  services: Partial<FrameServices> = {},
  signal?: AbortSignal,
) {
  const reported: UsageRecord[] = [];
  const base = testFrame();
  const outcome = await runInFrame(
    {
      ...base,
      execution: { ...base.execution, ...(signal === undefined ? {} : { signal }) },
      services: { reportUsage: (record) => void reported.push(record), ...services },
    },
    () =>
      work().then(
        (result) => ({ result, error: undefined }),
        (error: unknown) => ({ result: undefined, error }),
      ),
  );
  return { ...outcome, reported };
}

describe("a value the text does not hold", () => {
  it("found at the second try: both answers count, both calls are metered as the policy's", async () => {
    const { detect, asked, said } = detectionOf(
      found("Dana Cohen", "12 Main Street"),
      found("12 Main St"),
    );

    const { ranges, usage } = await detect(TEXT, [PiiKind.PersonName]);

    expect(said).toEqual([]);
    expect(ranges.map(({ start, end }) => TEXT.slice(start, end))).toEqual([
      "Dana Cohen",
      "12 Main St",
    ]);
    expect(usage.map(({ caller }) => caller)).toEqual([
      "pii:names-pii-policy",
      "pii:names-pii-policy",
    ]);
    expect(asked).toHaveLength(2);
  });

  it("the second question names only the values not found, and asks for the exact text or nothing", async () => {
    const { detect, asked } = detectionOf(found("Dana Cohen", "12 Main Street"), found());

    await detect(TEXT, [PiiKind.PersonName]);

    const [first = [], second = []] = asked;
    expect(second.slice(0, first.length).map((message) => message.text)).toEqual(
      first.map((message) => message.text),
    );
    const more = second.slice(first.length).map((message) => message.text);
    expect(more.join("\n")).toContain("12 Main Street");
    expect(more.join("\n")).not.toContain("Dana Cohen");
    expect(more.at(-1)).toMatch(/exact/);
    expect(more.at(-1)).toMatch(/leave out/i);
  });

  it("left out at the second try: the call goes on with what was found", async () => {
    const { detect, said } = detectionOf(found("Dana Cohen", "Mr. Nobody", "Mx. None"), found());

    const { ranges, usage } = await detect(TEXT, [PiiKind.PersonName]);

    expect(ranges).toHaveLength(1);
    expect(usage).toHaveLength(2);
    // one line: which kinds and how many, never a value
    expect(said).toEqual([
      JSON.stringify([
        "pii.model-values-left-out",
        'PII policy names-pii-policy: asked again, the detection model left out every value the text does not hold (2, of the kinds: "person-name")',
      ]),
    ]);
  });

  it.each([
    ["not found twice", found("Mr. Nobody Else")],
    ["no JSON at the second try", "Sorry, it was Mr. Nobody"],
  ])("%s: refused, with both calls' spend and no value in the error", async (_name, answer) => {
    const { detect, asked, said } = detectionOf(found("Mr. Nobody"), answer);

    const { error, reported } = await inStep(() => detect(TEXT, [PiiKind.PersonName]));

    expect(error).toBeInstanceOf(PiiError.DetectionFailed);
    const failed = error as PiiError.DetectionFailed;
    expect(failed.usage).toHaveLength(2);
    expect(failed.message).toContain("names-pii-policy");
    expect(`${failed.message}${String(failed.cause)}${said.join("")}`).not.toMatch(/Nobody|Dana/);
    // the error carries the spend: nothing is told twice
    expect(reported).toEqual([]);
    expect(asked).toHaveLength(2);
  });
});

describe("no second question", () => {
  it("when every value is found, or none is named", async () => {
    for (const answer of [found("Dana Cohen"), found()]) {
      const { detect, asked, said } = detectionOf(answer);
      await detect(TEXT, [PiiKind.PersonName]);
      expect(asked).toHaveLength(1);
      expect(said).toEqual([]);
    }
  });

  it("when the first one used the budget up: the budget's error, and the first call's spend is told", async () => {
    const { detect, asked } = detectionOf(found("Mr. Nobody"));
    const breach = new LimitError.Budget({
      budget: { name: "small-budget" },
      scope: BudgetScope.Execution,
      key: "k",
      maxSpend: usd(1),
      spent: usd(1),
      path: [],
      spentUsd: usd(1),
    });
    const extras: unknown[] = [];

    const { error, reported } = await inStep(() => detect(TEXT, [PiiKind.PersonName]), {
      breachIf: (extra) => {
        extras.push(extra);
        return breach;
      },
    });

    expect(error).toBe(breach);
    expect(asked).toHaveLength(1);
    expect(reported.map(({ caller }) => caller)).toEqual(["pii:names-pii-policy"]);
    expect(extras).toEqual([
      {
        usd: reported[0]?.costUsd,
        tokens: (reported[0]?.inputTokens ?? 0) + (reported[0]?.outputTokens ?? 0),
      },
    ]);
  });

  it("when the execution was cancelled meanwhile", async () => {
    const { detect, asked } = detectionOf(found("Mr. Nobody"));
    const cancelled = new Error("cancelled");

    const { error, reported } = await inStep(
      () => detect(TEXT, [PiiKind.PersonName]),
      {},
      AbortSignal.abort(cancelled),
    );

    expect(error).toBe(cancelled);
    expect(asked).toHaveLength(1);
    expect(reported).toHaveLength(1);
  });
});

describe("a model that does not answer the second question in time", () => {
  it("fails with the provider's error, the first call's spend told, and is not asked a third time", async () => {
    const timeout = new Error("the model did not answer in time");
    const { detect, asked } = detectionOf(found("Mr. Nobody"), timeout);

    const { error, reported } = await inStep(() => detect(TEXT, [PiiKind.PersonName]));

    expect(error).toBe(timeout);
    expect(asked).toHaveLength(2);
    expect(reported.map(({ caller }) => caller)).toContain("pii:names-pii-policy");
  });

  it("never holds the log: its lines are masked without the model", async () => {
    const { detect, asked } = detectionOf();
    const policy = runtimePolicyOf({
      meta: { name: "names-pii-policy", rules: [PiiKind.PersonName.mask()], deps: [] },
      instance: {},
      key: "k",
      detection: detect,
    });
    const mask = observabilityMaskOf(new PiiPolicySet([policy], "field-key"));

    expect(await mask.value(TEXT)).toBe(TEXT);
    expect(asked).toEqual([]);
  });
});

@Application({
  name: "second-ask-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SensitiveWorkflow],
  executionContext: ShopExecutionContext,
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
})
class SecondAskApplication {}

it.each([
  ["found at the second try", "Dana Cohen"],
  ["not found twice", "Dana C."],
])("%s: what the model named is in no span and no log line", async (_name, second) => {
  resetLogged();
  const exporter = new InMemorySpanExporter();
  const book = new ScriptBook();
  const detector = book.scriptOf("pii:names-pii-policy");
  detector.respondWith((request) => {
    const text = requestText(request);
    if (!text.includes("Dana Cohen")) return replyWith(found());
    return replyWith(found(text.includes("Dana C.") ? second : "Dana C."));
  });
  book.scriptOf("router:desk-router").thenReturn(routeTo(DeskAgent));
  book.scriptOf("agent:desk-agent").thenReturn(replyWith("ok"));
  const app = await createTestAppWith(SecondAskApplication, {
    processEnv: { [PII_KEY_VARIABLE]: "test-key" },
    tracerProvider: new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    }),
    gateway: createScriptedGateway(book),
  });

  await execute(app, DeskStart, { text: "Dana Cohen asks for a refund" }).catch(() => undefined);
  await app.close();

  const spans = exporter.getFinishedSpans();
  expect(spans.map(({ name }) => name)).toContain("pii-detector:names-pii-policy");
  expect(detector.requests.length).toBeGreaterThanOrEqual(2);
  const told = spans.map(({ attributes, events, status }) => ({ attributes, events, status }));
  expect(JSON.stringify([told, logged])).not.toContain("Dana C.");
});

describe("the span of a detection", () => {
  it("carries what a second question spent before it failed half way", async () => {
    const cut = withPartialSpend(new Error("cut"), {
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const { detect } = detectionOf(found("Mr. X"), cut);
    const told: SpanUsage[] = [];
    const tracing: SpanEmitter = {
      span: (_frame, _spec, work) =>
        work({
          traceparent: "",
          traceHeaders: {},
          setOutput: () => undefined,
          setUsage: (spent) => void told.push(spent),
        }),
      bind: (_trace, work) => work(),
    };
    const frame = testFrame();

    await expect(
      runInFrame({ ...frame, execution: { ...frame.execution, tracing } }, () =>
        detect(TEXT, [PiiKind.PersonName]),
      ),
    ).rejects.toThrow("cut");

    expect(told).toHaveLength(1);
    expect(told[0]?.inputTokens).toBeGreaterThanOrEqual(100);
    expect(told[0]?.outputTokens).toBeGreaterThanOrEqual(50);
  });

  const COST = { cost: usd(0.01) };
  /** The attributes of the detections' spans of one run, whose first question names a value the text does not hold. */
  async function spansOf(second: ScriptedTurn) {
    const exporter = new InMemorySpanExporter();
    const book = new ScriptBook();
    book
      .scriptOf("pii:names-pii-policy")
      .respondWith((request) =>
        requestText(request).includes("Dana C.")
          ? second
          : replyWith(
              requestText(request).includes("Dana Cohen") ? found("Dana C.") : found(),
              COST,
            ),
      );
    book.scriptOf("router:desk-router").thenReturn(routeTo(DeskAgent));
    book.scriptOf("agent:desk-agent").thenReturn(replyWith("ok"));
    const app = await createTestAppWith(SecondAskApplication, {
      processEnv: { [PII_KEY_VARIABLE]: "test-key" },
      tracerProvider: new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      }),
      gateway: createScriptedGateway(book),
    });
    const text = "Dana Cohen asks for a refund";
    const status = await execute(app, DeskStart, { text }).then(
      (output) => output.status,
      () => "refused",
    );
    await app.close();
    const spans = exporter.getFinishedSpans().filter(({ name }) => name.startsWith("pii-detector"));
    return { status, attributes: spans.map(({ attributes }) => attributes) };
  }

  it("names the model, and carries the tokens and the cost of a detection that is refused or fails too", async () => {
    const passed = await spansOf(replyWith(found("Dana Cohen"), COST));
    const refused = await spansOf(replyWith(found("Dana C."), COST));
    const failed = await spansOf(failWith(ModelFailure.ServerError));

    expect([passed.status, refused.status, failed.status]).toEqual([
      ExecutionStatus.Finished,
      "refused",
      "refused",
    ]);
    for (const { attributes } of [passed, refused, failed]) {
      expect(attributes.length).toBeGreaterThan(0);
      for (const one of attributes) {
        expect(one["gen_ai.request.model"]).toEqual(expect.stringContaining("/"));
        expect(one).toHaveProperty(["gen_ai.usage.input_tokens"]);
        expect(one).toHaveProperty(["gen_ai.usage.output_tokens"]);
        expect(one["agboss.cost.usd"]).toBeGreaterThan(0);
      }
      expect(JSON.stringify(attributes)).not.toContain("Dana");
    }
    // both questions of the refused one
    const costs = refused.attributes.map((one) => one["agboss.cost.usd"]);
    expect(costs).toContainEqual(expect.closeTo(0.02, 6));
  });
});

describe("in a run", () => {
  const test = testWith(SensitiveApplication);

  /** The detection's script: `Dana C.` for a text that names her, then `second`. */
  const secondly = (request: Parameters<typeof requestText>[0], second: string) => {
    const text = requestText(request);
    if (!text.includes("Dana Cohen")) return replyWith(found());
    return replyWith(text.includes("Dana C.") ? second : found("Dana C."));
  };

  test("found at the second try: the agent reads the mask, the stream and the records hold neither", async ({
    app,
    mockModel,
  }) => {
    mockModel(NamesPiiPolicy).respondWith((request) => secondly(request, found("Dana Cohen")));
    mockModel(DeskRouter).thenReturn(routeTo(DeskAgent));
    mockModel(DeskAgent).thenReturn(replyWith("ok"));
    const events: ExecutionStreamEvent[] = [];

    const run = await execute(
      app,
      DeskStart,
      { text: "Dana Cohen asks for a refund" },
      { onStream: (event) => events.push(event) },
    );

    expect(run.status).toBe(ExecutionStatus.Finished);
    expect(mockModel(DeskAgent).requests.map(requestText).join()).toContain("<person-name>");
    expect(mockModel(DeskAgent).requests.map(requestText).join()).not.toContain("Dana Cohen");
    expect(JSON.stringify(events)).not.toMatch(/Dana C/);
    expect(mockModel(NamesPiiPolicy).requests.length).toBeGreaterThanOrEqual(2);
  });

  test("not found twice: the agent's own model is not called (it has no script), no event names the value", async ({
    app,
    mockModel,
  }) => {
    mockModel(NamesPiiPolicy).respondWith((request) => secondly(request, found("Dana C.")));
    mockModel(DeskRouter).thenReturn(routeTo(DeskAgent));
    const events: ExecutionStreamEvent[] = [];

    const error: unknown = await execute(
      app,
      DeskStart,
      { text: "Dana Cohen asks for a refund" },
      { onStream: (event) => events.push(event) },
    ).catch((caught: unknown) => caught);

    expect(String(error)).toContain("names-pii-policy");
    expect(String(error)).not.toMatch(/Dana/);
    expect(JSON.stringify(events)).not.toMatch(/Dana C/);
  });
});
