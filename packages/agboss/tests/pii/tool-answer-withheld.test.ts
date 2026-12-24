/**
 * #1763: a detector that fails on a tool's answer, after the tool ran. The payment is made, so the step does not fail: its
 * answer is withheld from everyone, and the model reads that it must not call again.
 */
import { createHash } from "node:crypto";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { beforeEach, describe, expect } from "vitest";
import { ANSWER_WITHHELD } from "../../src/graph/agent-loop/withheld-answer.js";
import { ExecutionAuditEventKind } from "../../src/infrastructure/execution-audit-log.repository.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { collect, instanceMeter, valueOf } from "../metrics/support/metric-reader.js";
import {
  AgainStart,
  BackedStart,
  FailingDetectorApplication,
  paid,
  PAYER,
  PayingAgent,
  PayTool,
} from "./tool-answer-withheld.fixture.js";

const exporter = new InMemorySpanExporter();
const meter = instanceMeter();
const test = testWith(FailingDetectorApplication, {
  instances: [{ meterProvider: meter.provider }],
  tracerProvider: new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
});

beforeEach(() => {
  paid.reset();
  resetLogged();
  exporter.reset();
});

/** The model pays, then answers. */
const payThenAnswer = (script: { thenReturn(turn: never): unknown }): void => {
  script.thenReturn(callTool(PayTool, { amount: "seven" }) as never);
  script.thenReturn(replyWith("paid, the receipt is withheld") as never);
};

describe("#1763: a tool's answer the detector could not read", () => {
  for (const [how, start] of [
    ["a backup payment behind .onError", BackedStart],
    ["an agent that tries again behind .onError", AgainStart],
  ] as const)
    test(`${how}: paid once, and the step goes on`, async ({ app, mockModel }) => {
      payThenAnswer(mockModel(PayingAgent));

      const result = await execute(app, start, { text: "pay" });

      expect(result).toMatchObject({ output: { text: "paid, the receipt is withheld" } });
      expect(paid.by).toEqual(["tool"]);
    });

  test("the model reads that it ran and must not be called again, and the detector is asked once", async ({
    app,
    mockModel,
  }) => {
    const script = mockModel(PayingAgent);
    payThenAnswer(script);

    await execute(app, BackedStart, { text: "pay" });

    const read = JSON.stringify(script.requests.at(-1));
    expect(read).toMatch(
      /the tool HAS run and what it did stands: only its answer was withheld, .+ \(reason: detection\)\. Do not call it again .+ \(call id: [^)]+\)/,
    );
    expect(read).not.toContain(PAYER);
    expect(paid.asked.filter((text) => text.includes(PAYER))).toHaveLength(1);
  });

  test("its answer is in no record, history, observer event, span or log line: a placeholder stands there", async ({
    app,
    mockModel,
  }) => {
    payThenAnswer(mockModel(PayingAgent));

    const result = await execute(app, BackedStart, { text: "pay" }, { includeRecord: true });

    expect(result.record?.toolCalls).toMatchObject([
      { status: "succeeded", output: ANSWER_WITHHELD },
    ]);
    const history = await app
      .resolve(ExecutionHistoryRepository)
      .findAllByExecutionId(result.executionId);
    expect(JSON.stringify(history)).toContain(ANSWER_WITHHELD);
    expect(paid.ends.map(({ output }) => output)).toEqual([ANSWER_WITHHELD]);
    const spans = exporter.getFinishedSpans().map(({ name, attributes, events, status }) => ({
      ...{ name, attributes, events, status },
    }));
    expect(spans.length).toBeGreaterThan(0);
    for (const told of [result, history, paid.ends, spans, logged])
      expect(JSON.stringify(told)).not.toContain(PAYER);
  });

  test("told as a row of the audit log, to the observers and as a metric, with the tool and the call", async ({
    app,
    mockModel,
  }) => {
    payThenAnswer(mockModel(PayingAgent));
    const labels = { workflow: "backed-workflow", tool: "pay-tool" };
    const metric = "agboss.instance.pii.tool_answers_withheld";
    const before = valueOf(await collect(meter), metric, labels) ?? 0;

    const { executionId } = await execute(app, BackedStart, { text: "pay" });

    const rows = (
      await app.auditLogOf({ tenantId: "default", rootExecutionId: executionId })
    ).filter(({ kind }) => kind === ExecutionAuditEventKind.ToolAnswerWithheld);
    const step = paid.withheld[0]?.step;
    expect(rows).toEqual([
      expect.objectContaining({
        kind: "pii.tool-answer-withheld",
        rootExecutionId: executionId,
        executionId,
        tool: "pay-tool",
        callHash: createHash("sha256")
          .update(`${step?.idempotencyKey ?? ""}\0${paid.withheld[0]?.callId ?? ""}`)
          .digest("hex"),
        reason: "detection",
        step: expect.objectContaining({ nodeId: "paying-agent" }) as unknown,
      }),
    ]);
    expect(paid.withheld).toMatchObject([{ tool: "pay-tool", executionId, reason: "detection" }]);
    expect(JSON.stringify([rows, paid.withheld])).not.toContain(PAYER);
    expect(valueOf(await collect(meter), metric, labels)).toBe(before + 1);
  });

  test("a detector that is down for every text from then on: the row of the audit log still names its tree", async ({
    app,
    mockModel,
  }) => {
    paid.fails = "on-all-from-then-on";
    // the next model call is refused (its input is new text), so the step ends after the first turn
    mockModel(PayingAgent).thenReturn(callTool(PayTool, { amount: "seven" }));

    const { executionId } = await execute(app, BackedStart, { text: "pay" });

    const rows = await app.auditLogOf({ tenantId: "default", rootExecutionId: executionId });
    expect(rows).toMatchObject([{ kind: "pii.tool-answer-withheld", tool: "pay-tool" }]);
  });

  test("a detector that does not answer in time: withheld too, asked once", async ({
    app,
    clock,
    mockModel,
  }) => {
    paid.fails = "hangs";
    payThenAnswer(mockModel(PayingAgent));

    const run = execute(app, BackedStart, { text: "pay" });
    for (let turn = 0; turn < 12; turn += 1) await clock.advance(seconds(5));

    expect(await run).toMatchObject({ output: { text: "paid, the receipt is withheld" } });
    expect(paid.by).toEqual(["tool"]);
  });

  test("a detector that fails on the arguments still fails the step: nothing was paid", async ({
    app,
    mockModel,
  }) => {
    paid.fails = "on-the-amount";
    // the model is not asked again: the step ends at the refused arguments
    mockModel(PayingAgent).thenReturn(callTool(PayTool, { amount: "seven" }));

    const result = await execute(app, BackedStart, { text: "pay" });

    expect(paid.by).toEqual(["backup"]);
    expect(result).toMatchObject({ output: { text: "paid elsewhere" } });
    expect(paid.withheld).toEqual([]);
  });
});
