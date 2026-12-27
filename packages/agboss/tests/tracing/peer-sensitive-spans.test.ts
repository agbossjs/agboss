/**
 * #1763 — a `sensitive` field of an A2A peer's contract in what leaves the run: every span shows the placeholder
 * (attributes, events, status), and `result.record` keeps what the history keeps, while the action got the values.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Action,
  Application,
  ExecutionStatus,
  Idempotency,
  OutboundRecovery,
  PiiAction,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../src/index.js";
import { AgentEvent } from "@a2a-js/sdk/server";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { Nested, Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { hydrated } from "../../src/dto/hydrate.js";
import type { DtoClass } from "../../src/dto/types.js";
import { executionHistoryRecordOfJson } from "../../src/infrastructure/stored-history.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { days, hours, seconds, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { placedSecretOf } from "../pii/support/placed-secret.js";
import { asFixture } from "../helpers/as-fixture.js";
import { treeRulesOf } from "../../src/pii/tree-rules.js";
import { AppTrace, MASK_FAILED } from "../../src/tracing/app-trace.js";
import { endSpan } from "../../src/tracing/span-end.js";
import { heldHidden, knownIn } from "../../src/tracing/span-known.js";
import { OtelCallbackHandler } from "../../src/tracing/otel-handler.js";
import type { TraceContext, TraceMask } from "../../src/tracing/types.js";
import { call } from "./callbacks.js";
import { execute, onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { AGENT_URL, SdkAgent, agentMessage, dataPart } from "../a2a/client/support/sdk-agent.js";

const CARD = "4111-1111-1111-1111";
const PIN = "pin-9731";

class ChargeAskDto {
  @Text({ prompt: "what to charge" })
  text!: string;

  @Text({ prompt: "the card number", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

class HeavyDto {
  @Nested(ChargeAskDto, { prompt: "the body", observability: "summary" })
  body!: ChargeAskDto;
}

class ChargeReplyDto {
  @Text({ prompt: "what was done" })
  text!: string;

  @Text({ prompt: "the card's pin", sensitive: PiiAction.mask() })
  pin!: string;
}

/** A stateless answer: the call's stored result holds the message, so the pin too. */
const agent = new SdkAgent({
  script: async (context, bus) => {
    bus.publish(
      AgentEvent.message(agentMessage(context, [dataPart({ text: "charged", pin: PIN })])),
    );
    bus.finished();
  },
});

/** What a payment gateway refuses the charge with, when it is asked. */
const refusing: { text: string | undefined } = { text: undefined };

/** What the action gives the peer that its contract does not have, and pays with. */
const extra: { fields: Readonly<Record<string, unknown>> } = { fields: {} };

@A2AAgent({
  name: "sealed-desk-agent",
  url: AGENT_URL,
  input: ChargeAskDto,
  output: ChargeReplyDto,
  costPerCall: usd(0),
})
class SealedDeskAgent extends A2AClient<ChargeAskDto, ChargeReplyDto> {
  constructor() {
    super({ fetcher: (input, init) => agent.fetcher(input, init) });
  }
}

const answers: unknown[] = [];

@Action({
  timeout: seconds(30),
  name: "sealed-charge-action",
  description: "Charges through the peer",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  deps: [SealedDeskAgent, Idempotency],
})
class SealedChargeAction {
  constructor(
    private readonly peer: SealedDeskAgent,
    private readonly idempotency: Idempotency,
  ) {}

  async execute({ message }: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<void> {
    // with more fields than the peer's contract has, when a test asks for them: the call is made, they are never sent
    const ask = {
      text: message.text,
      cardNumber: CARD,
      ...extra.fields,
    };
    const { text } = refusing;
    if (text !== undefined)
      await this.idempotency.sendOnce({
        name: "pay",
        target: "gateway",
        operation: "charge",
        request: ask,
        timeout: seconds(5),
        ttl: hours(48),
        send: () => Promise.reject(new Error(text)),
        isDefiniteFailure: () => true,
        recovery: OutboundRecovery.permanentLookup<never>(() =>
          Promise.reject(new Error("not asked")),
        ),
      });
    answers.push(await this.peer.execute(ask, { key: "charge" }));
    // the same call again in the step: replayed from the stored result
    answers.push(await this.peer.execute(ask, { key: "charge" }));
  }
}

@WorkflowStart({
  name: "sealed-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
class SealedStart {}

@WorkflowFinish({
  name: "sealed-workflow-finish",
  description: "Done",
  output: WorkflowStartTextDto,
})
class SealedFinish {}

@Workflow({
  name: "sealed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  providers: [SealedDeskAgent],
  flow: [onStart(SealedStart).toAction(SealedChargeAction).toFinish(SealedFinish)],
})
class SealedWorkflow {}

@Application({
  name: "sealed-calls-application",
  version: "1.0.0",
  storage: sqliteTestStorage({ pii: { secret: "PEER_TRACE_PII_SECRET" } }),
  workflows: [SealedWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class SealedCallsApplication {}

const dir = mkdtempSync(join(tmpdir(), "agboss-peer-trace-"));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const exporter = new InMemorySpanExporter();
const started = (file: string) =>
  createTestAppWith(SealedCallsApplication, {
    tracerProvider: new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    }),
    processEnv: {
      AGBOSS_SQLITE_TEST_PATH: join(dir, file),
      AGBOSS_SQLITE_TEST_IDEMPOTENCY: "peer-trace-test-idempotency-secret-0123456789",
      PEER_TRACE_PII_SECRET: "peer-trace-test-pii-secret-0123456789",
    },
    handleSignals: false,
  });

/** What each exported span holds, as text. */
const exported = () =>
  exporter.getFinishedSpans().map(({ name, attributes, events, status }) => ({
    name,
    text: JSON.stringify([attributes, events, status]),
  }));
const holdsSecret = (text: string): boolean => text.includes(CARD) || text.includes(PIN);
const leaking = () => exported().filter(({ text }) => holdsSecret(text));

beforeEach(() => {
  answers.length = 0;
  refusing.text = undefined;
  extra.fields = {};
  exporter.reset();
});

/** A handler of LangChain's callbacks whose spans are masked by the fields of the peer's request. */
function handlerOf(
  dtos: readonly DtoClass[] = [ChargeAskDto],
  traceData: TraceMask["traceData"] = (data) => Promise.resolve(data),
) {
  const app = new AppTrace(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
  );
  const graph = { nodes: new Map(), dtos: new Map(dtos.map((dto) => [dto.name, dto])) };
  const rules = treeRulesOf(() => [{ graph }]);
  app.join("w", { traceData, rules });
  const run = asFixture<TraceContext>({ bundle: "w", threadId: "t", tenantId: "default" });
  return { app, handler: new OtelCallbackHandler(app, app.provider.getTracer("test"), run) };
}

describe("#1763: an A2A peer's sensitive fields in what leaves the run", () => {
  it("are placeholders in every span and in result.record; the action got the values", async () => {
    const app = await started("answered.db");
    try {
      const output = await execute(
        app,
        SealedStart,
        { text: "charge 10 USD" },
        { includeRecord: true },
      );
      expect(output.status).toBe(ExecutionStatus.Finished);
      expect(output.record?.a2aCalls).toMatchObject([
        { input: { cardNumber: "<card-number>" }, output: { pin: "<pin>" } },
        { input: { cardNumber: "<card-number>" }, output: { pin: "<pin>" } },
      ]);
      expect(holdsSecret(JSON.stringify(output.record))).toBe(false);
    } finally {
      await app.close();
    }
    expect(answers[0]).toEqual({ text: "charged", pin: PIN });
    expect(leaking()).toEqual([]);
    const sent = exported().find(({ name }) => name.startsWith("outbound."));
    expect(sent?.text).toContain("<card-number>");
    expect(sent?.text).toContain("charge 10 USD");
  });

  it("are in no span at a random depth of the request, among random fields", async () => {
    const app = await started("placed.db");
    try {
      const placed = placedSecretOf("cardNumber", CARD, { text: "hi", cardNumber: "x" });
      await fc.assert(
        fc.asyncProperty(placed, async (fields) => {
          extra.fields = { ...fields, text: "charge 10 USD" };
          refusing.text = `invalid cardNumber ${CARD}`;
          await expect(execute(app, SealedStart, { text: "charge 10 USD" })).rejects.toThrow();
        }),
        { numRuns: 15 },
      );
    } finally {
      await app.close();
    }
    expect(exported().some(({ text }) => text.includes("x_"))).toBe(true);
    expect(leaking()).toEqual([]);
  });

  it("are in no span's exception when a gateway's refusal quotes them, however the step wraps it", async () => {
    refusing.text = `invalid cardNumber ${CARD}`;
    const app = await started("refused.db");
    try {
      await expect(execute(app, SealedStart, { text: "charge 10 USD" })).rejects.toThrow();
    } finally {
      await app.close();
    }
    expect(exported().some(({ text }) => text.includes("exception.message"))).toBe(true);
    expect(leaking()).toEqual([]);
  });

  const refused = new Error(`refused ${CARD}`);
  it.each([
    ["an error of a chain", "Chain", refused, "refused <card-number>"],
    ["an error of a tool", "Tool", refused, "refused <card-number>"],
    ["an error of a retriever", "Retriever", refused, "refused <card-number>"],
    [
      "an error made of another",
      "Chain",
      new Error(`failed: ${refused.message}`, { cause: refused }),
      "failed: refused <card-number>",
    ],
    [
      "errors together",
      "Chain",
      new AggregateError([refused], `both ${CARD}`),
      "both <card-number>",
    ],
    ["a thrown object", "Chain", { reason: refused.message }, '{"reason":"refused <card-number>"}'],
    ["a thrown text", "Chain", refused.message, "refused <card-number>"],
  ])("a value the run was given is hidden in %s, the rest of its text stays", async (...one) => {
    const [, kind, thrown, message] = one;
    const { app, handler } = handlerOf();
    const given = { cardNumber: CARD };

    call(
      handler,
      `handle${kind}Start`,
      {},
      kind === "Chain" ? given : JSON.stringify(given),
      "run-1",
    );
    call(handler, `handle${kind}Error`, thrown, "run-1");
    await app.leave();

    expect(exporter.getFinishedSpans()[0]?.status.message).toBe(message);
    expect(leaking()).toEqual([]);
  });

  it.each([
    ["the run around it", "run-1", "run-2"],
    ["a run inside it, whose error it throws on in its own", "run-2", "run-1"],
  ])("a value given to %s is hidden too", async (_, holder, thrower) => {
    const { app, handler } = handlerOf();
    const givenTo = (run: string) => (run === holder ? { cardNumber: CARD } : { note: "x" });
    const outer = thrower === "run-1" ? new Error(`failed: ${CARD}`, { cause: refused }) : refused;

    call(handler, "handleChainStart", {}, givenTo("run-1"), "run-1");
    call(handler, "handleChainStart", {}, givenTo("run-2"), "run-2", "run-1");
    call(handler, "handleChainError", refused, "run-2");
    call(handler, "handleChainError", outer, "run-1");
    await app.leave();

    const messages = exporter.getFinishedSpans().map(({ status }) => status.message);
    expect(messages).toHaveLength(2);
    expect(messages.every((message) => message?.includes("<card-number>"))).toBe(true);
    expect(leaking()).toEqual([]);
  });

  it("an error in a run's output is told with the values the run holds hidden", async () => {
    const { app, handler } = handlerOf();
    const lastError = { name: "Error", code: "Error", message: `refused ${CARD}` };

    call(handler, "handleChainStart", {}, { note: "x" }, "run-1");
    call(handler, "handleChainEnd", { scope: [{ cardNumber: CARD }], lastError }, "run-1");
    await app.leave();

    expect(leaking()).toEqual([]);
    expect(exported()[0]?.text).toContain("refused <card-number>");
  });

  it("are in no exception when the run's input holds them below a field shown as its summary", async () => {
    const { app, handler } = handlerOf();
    const heavy = hydrated(HeavyDto, { body: { text: "x", cardNumber: CARD } });

    call(handler, "handleChainStart", {}, { heavy }, "run-1");
    call(handler, "handleChainError", new Error(`refused ${CARD}`), "run-1");
    await app.leave();

    expect(leaking()).toEqual([]);
  });

  class CardRefused extends Error {
    static readonly code = "card.refused";
    override readonly name = `Refused ${CARD}`;
    readonly code = `refused-${CARD}`;
  }
  const failing = () => Promise.reject(new Error("the detector is down"));
  it.each([
    [
      "the mask fails",
      failing,
      new CardRefused("refused"),
      "CardRefused (card.refused)",
      "CardRefused",
    ],
    [
      "the mask gives up in time",
      () => Promise.resolve(MASK_FAILED),
      new CardRefused("refused"),
      "CardRefused (card.refused)",
      "CardRefused",
    ],
    ["its class has no code", failing, new TypeError("refused"), "TypeError", "TypeError"],
    ["a plain Error has no code", failing, new Error("refused"), "Error", "Error"],
    ["it is no error", failing, "refused", "a thrown value that is no Error", MASK_FAILED],
  ])("where %s an error is told by its class and its class's code", async (...one) => {
    const [, traceData, thrown, message, expectedType] = one;
    const { app, handler } = handlerOf([ChargeAskDto], traceData);

    call(handler, "handleChainStart", {}, {}, "run-1");
    call(handler, "handleChainError", thrown, "run-1");
    await app.leave();

    const [span] = exporter.getFinishedSpans();
    expect(span?.status.message).toBe(message);
    expect(span?.events[0]?.attributes?.["exception.message"]).toBe(message);
    expect(span?.events[0]?.attributes?.["exception.type"]).toBe(expectedType);
    expect("output.value" in (span?.attributes ?? {})).toBe(false);
    expect(leaking()).toEqual([]);
  });

  it("an error's text that names the field is hidden whole: its class and code are told", async () => {
    const { app, handler } = handlerOf();

    call(handler, "handleChainStart", {}, {}, "run-1");
    call(handler, "handleChainError", new CardRefused("card number 12 refused"), "run-1");
    await app.leave();

    expect(exporter.getFinishedSpans()[0]?.status.message).toBe("CardRefused (card.refused)");
  });

  it("a name given to an error at run time is hidden like its text", async () => {
    const { app, handler } = handlerOf();

    call(handler, "handleChainStart", {}, { cardNumber: CARD }, "run-1");
    call(handler, "handleChainError", new CardRefused("refused"), "run-1");
    await app.leave();

    const [span] = exporter.getFinishedSpans();
    expect(span?.events[0]?.attributes).toEqual({
      "exception.type": "Refused <card-number>",
      "exception.message": "refused",
    });
  });

  it("an error of a workflow with no sensitive field keeps its text", async () => {
    const { app, handler } = handlerOf([]);

    call(handler, "handleChainStart", {}, { note: "x" }, "run-1");
    call(handler, "handleChainError", new Error("no such order"), "run-1");
    await app.leave();

    expect(exporter.getFinishedSpans()[0]?.status.message).toBe("no such order");
  });

  it("uses exception.type 'Error' for a thrown non-Error value", async () => {
    const { app, handler } = handlerOf();

    call(handler, "handleChainStart", {}, {}, "run-1");
    call(handler, "handleChainError", "plain failure", "run-1");
    await app.leave();

    expect(exporter.getFinishedSpans()[0]?.events[0]?.attributes?.["exception.type"]).toBe("Error");
  });

  it("does not emit exception events on a clean finish, sets numeric end attributes, tracks readiness, and clears live spans", async () => {
    let releaseMask: (text: string) => void = () => undefined;
    const { app } = handlerOf(
      [],
      () =>
        new Promise<string>((resolve) => {
          releaseMask = resolve;
        }),
    );
    const span = app.provider.getTracer("test").startSpan("numeric-span");
    const spanId = span.spanContext().spanId;
    const open = {
      span,
      ready: Promise.resolve(),
      masks: [
        {
          traceData: () =>
            new Promise<string>((resolve) => {
              releaseMask = resolve;
            }),
        },
      ],
      known: (v: unknown) => v,
    };
    app.live.set(spanId, open);

    const track = vi.spyOn(app, "track");
    endSpan(app, open, { numbers: { "gen_ai.usage.input_tokens": 12 }, output: "done" });
    expect(app.live.has(spanId)).toBe(false);
    expect(track).toHaveBeenLastCalledWith(open.ready);

    let left = false;
    const leaving = app.leave().then(() => {
      left = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(left).toBe(false);
    releaseMask("done");
    await leaving;

    const finished = exporter.getFinishedSpans()[0];
    expect(finished?.attributes["gen_ai.usage.input_tokens"]).toBe(12);
    expect(finished?.attributes["output.value"]).toBe("done");
    expect(finished?.events).toEqual([]);
  });

  it("does not set undefined numbers or invoke setAttributes when numbers is absent", async () => {
    const app = new AppTrace(
      new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
    );
    const span = app.provider.getTracer("test").startSpan("no-numbers");
    let calls = 0;
    const original = span.setAttributes.bind(span);
    span.setAttributes = (attrs) => {
      calls += 1;
      return original(attrs);
    };
    endSpan(app, { span, ready: Promise.resolve(), masks: [], known: (v) => v }, {});
    await app.leave();

    expect(calls).toBe(0);
  });

  it("heldHidden ignores masks without rules and knownIn composes with parent span known", () => {
    expect(heldHidden([{ traceData: (d) => Promise.resolve(d) }], { cardNumber: CARD })("hi")).toBe(
      "hi",
    );
    const app = new AppTrace(
      new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
    );
    const parent = {
      span: app.provider.getTracer("test").startSpan("parent"),
      ready: Promise.resolve(),
      masks: [],
      known: (v: unknown) => (typeof v === "string" ? v.replace("PARENT", "<p>") : v),
    };
    expect(knownIn(parent, [], {})("saw PARENT")).toBe("saw <p>");
    parent.span.end();
  });
});
