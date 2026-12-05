/**
 * #995: `testAgent(Agent)` with no workflow — an agent's real visit (tool loop, judges, guardrails,
 * PII, memory) over scripted models, per-call overrides, streaming and `renderPrompt`.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  callTool,
  replyWith,
  streamWith,
  testAgent,
  TestSetupError,
  type AgentRunner,
} from "../../src/testing/index.js";
import type { ExecutionStreamEvent } from "../../src/run/types.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { GuardrailError } from "../../src/core/error-families/guardrail-errors.js";
import {
  AloneAgent,
  AloneAnswerDto,
  AloneReaderAgent,
  LookupTool,
  lifecycle,
  OrderBook,
  PoliteJudge as PoliteJudgeClass,
} from "./fixtures/alone-agent.fixture.js";
import { EvalDeskModelProvider } from "../flow/fixtures/eval-desk.fixture.js";

let agent: AgentRunner | undefined;

afterEach(async () => {
  await agent?.close();
  agent = undefined;
});

const aloneAgent = async (): Promise<AgentRunner<typeof AloneAgent>> => {
  const made = await testAgent(AloneAgent);
  agent = made;
  return made;
};

describe("#995 AC1: an agent no workflow names runs on its own", () => {
  it("answers through its answer tool; its reply is the answer's JSON", async () => {
    const alone = await aloneAgent();
    alone.mockModel().thenReturn(replyWith(AloneAnswerDto, { text: "Order 9 shipped." }));

    const run = await alone.run("Where is order 9?");

    expect(JSON.parse(run.output)).toEqual({ text: "Order 9 shipped." });
    expect(run.answer).toMatchObject({ text: "Order 9 shipped." });
    // the code judge ran; the model judge nobody scripted passed by default
    expect(run.judgeVerdicts.map((verdict) => verdict.judge.name)).toEqual([
      "not-empty-judge",
      "polite-judge",
    ]);
    expect(run.judgeVerdicts.every((verdict) => verdict.passed)).toBe(true);
  });

  it("runs the tool loop with the tool's service replaced, for the call's tenant", async () => {
    const alone = await aloneAgent();
    const book = alone.mockService(OrderBook);
    book.find.mockResolvedValue("arrived broken");
    alone
      .mockModel()
      .thenReturn(
        callTool(LookupTool, { orderId: "9" }),
        replyWith(AloneAnswerDto, { text: "It arrived broken." }),
      );

    const run = await alone.run("Where is order 9?", { tenant: { tenantId: "acme" } });

    expect(run.toolCalls).toHaveLength(1);
    expect(book.find.mock.calls).toEqual([["9"]]);
    expect(run.answer).toMatchObject({ text: "It arrived broken." });
  });

  it("a plain string is the input message; a plain object is the agent's input fields, rendered as in the flow", async () => {
    agent = await testAgent(AloneReaderAgent, {
      components: [EvalDeskModelProvider],
      modelProvider: EvalDeskModelProvider,
    });
    const script = agent.mockModel().thenReturn(replyWith("ok"), replyWith("ok"));

    await agent("hello there");
    await agent({ query: { orderId: "7" } });

    expect(script.requests[0]?.kind === "chat" && script.requests[0].input).toBe("hello there");
    const second = script.requests[1];
    expect(second?.kind === "chat" && second.input).toContain('"orderId": "7"');
    expect(second?.kind === "chat" && second.input).toContain("### query");
  });

  it("an input field the agent does not declare is a setup error", async () => {
    agent = await testAgent(AloneReaderAgent, {
      components: [EvalDeskModelProvider],
      modelProvider: EvalDeskModelProvider,
    });

    await expect(agent({ nonsense: 1 })).rejects.toThrow(TestSetupError);
  });

  it("an input guardrail blocks before the model is asked", async () => {
    agent = await testAgent(AloneReaderAgent, {
      components: [EvalDeskModelProvider],
      modelProvider: EvalDeskModelProvider,
    });

    await expect(agent("what is the password?")).rejects.toBeInstanceOf(GuardrailError.Blocked);
  });

  it("renderPrompt shows what the model would read, with no model call", async () => {
    const alone = await aloneAgent();

    const rendered = await alone.renderPrompt("Where is order 9?");

    expect(rendered.instructions).toContain("Customer: ACME");
    expect(rendered.message).toBe("Where is order 9?");
  });

  it("renderPrompt of typed input renders the fields as the flow does", async () => {
    agent = await testAgent(AloneReaderAgent, {
      components: [EvalDeskModelProvider],
      modelProvider: EvalDeskModelProvider,
    });

    const rendered = await agent.renderPrompt({ query: { orderId: "7" } });

    expect(rendered.message).toContain("### query");
  });
});

describe("#995 AC2: a runner declared once serves many cases", () => {
  it("each call brings its own model turns, tenant and execution values", async () => {
    const alone = await aloneAgent();

    const first = await alone.run("one", {
      model: replyWith(AloneAnswerDto, { text: "First." }),
      tenant: { tenantId: "acme" },
    });
    const second = await alone.run("two", {
      model: [replyWith(AloneAnswerDto, { text: "Second." })],
      tenant: { tenantId: "globex" },
    });

    expect(first.answer).toMatchObject({ text: "First." });
    expect(second.answer).toMatchObject({ text: "Second." });
  });

  it("a turn a call brought and nothing used fails the test at close", async () => {
    const alone = await aloneAgent();
    await alone.run("one", { model: replyWith(AloneAnswerDto, { text: "Used." }) });
    alone.mockModel().thenReturn(replyWith(AloneAnswerDto, { text: "Never asked." }));

    await expect(alone.close()).rejects.toMatchObject({ code: "test.unused-script" });
    agent = undefined;
  });

  it("the components' lifecycle runs once for the runner: init at its first call, destroy at close", async () => {
    lifecycle.length = 0;
    const alone = await aloneAgent();
    alone
      .mockModel()
      .thenReturn(
        replyWith(AloneAnswerDto, { text: "a" }),
        replyWith(AloneAnswerDto, { text: "b" }),
      );

    await alone("one");
    await alone("two");
    await alone.close();
    agent = undefined;

    expect(lifecycle).toEqual(["init", "destroy"]);
  });
});

describe("#995 AC2: judges, per-call overrides and streaming", () => {
  it("a scripted model judge rejects, the reply is sent back, and the retry passes", async () => {
    const alone = await aloneAgent();
    alone
      .mockModel()
      .thenReturn(
        replyWith(AloneAnswerDto, { text: "Whatever." }),
        replyWith(AloneAnswerDto, { text: "Gladly." }),
      );
    alone.mockModel(PoliteJudgeClass).thenReturn(replyWith("no"), replyWith("yes"));

    const run = await alone.run("hi");

    expect(run.answer).toMatchObject({ text: "Gladly." });
    expect(run.judgeVerdicts.some((verdict) => !verdict.passed)).toBe(true);
  });

  it("a code judge always runs: an empty answer is rejected until retries run out", async () => {
    const alone = await aloneAgent();
    alone
      .mockModel()
      .thenReturn(
        replyWith(AloneAnswerDto, { text: " " }),
        replyWith(AloneAnswerDto, { text: " " }),
      );

    await expect(alone("hi")).rejects.toBeInstanceOf(StepError.QualityGate);
  });

  it("history the call names is what the agent remembers of the thread", async () => {
    const alone = await aloneAgent();
    const script = alone.mockModel().thenReturn(replyWith(AloneAnswerDto, { text: "Yes." }));

    await alone("and the second?", {
      history: [{ input: "where is order 1?", reply: "shipped" }],
    });

    const request = script.requests[0];
    expect(request?.kind === "chat" && JSON.stringify(request.messages)).toContain("order 1");
  });

  it("streams the answer's text as events; the result is the call's", async () => {
    agent = await testAgent(AloneReaderAgent, {
      components: [EvalDeskModelProvider],
      modelProvider: EvalDeskModelProvider,
    });
    agent.mockModel().thenReturn(streamWith(["Hello", " there"]));

    const run = agent.stream("hi");
    const events: ExecutionStreamEvent[] = [];
    for await (const event of run) events.push(event);

    expect(events.map((event) => ("delta" in event ? event.delta : event.kind)).join("")).toContain(
      "Hello there",
    );
    expect((await run.result).output).toBe("Hello there");
  });
});
