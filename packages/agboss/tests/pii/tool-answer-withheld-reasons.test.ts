/**
 * #1763: whatever fails on a tool's answer after the tool has run — a hook, a guardrail, a file, the file store — withholds the
 * answer and never fails the step: the payment is made, and the step behind `.onError` would pay again.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import type { ModelRequest } from "../../src/testing/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import {
  desk,
  DeskAgent,
  DeskApplication,
  DeskStart,
  PAYER,
  PayTool,
  StorelessDeskApplication,
  type Failing,
} from "./tool-answer-withheld-reasons.fixture.js";

const test = testWith(DeskApplication, { storage: "listed" });

beforeEach(() => {
  desk.reset();
  resetLogged();
});

const partsOf = (request: ModelRequest | undefined) =>
  request?.kind === "chat" ? request.parts : [];

/** A model that pays, and pays again unless it reads that the payment was made. */
const paysUntilTold = (request: ModelRequest) =>
  JSON.stringify(request).includes("HAS run and what it did stands")
    ? replyWith("paid")
    : callTool(PayTool, { amount: "seven" });

const REASONS: readonly (readonly [Failing, string, string])[] = [
  ["hook", "interceptor", "TypeError"],
  ["hook-shape", "interceptor", "ValidationError.DtoInvalid"],
  ["hook-blocks", "interceptor", "ValidationError.DtoInvalid"],
  ["guardrail", "guardrail", "StepError.Guardrail"],
  ["wrong-output", "output", "InvalidToolOutputError"],
  ["unreadable-output", "output", "InvalidToolOutputError"],
  ["unknown-file", "files", "FileError.Unavailable"],
  ["wrong-digest", "files", "FileError.Unavailable"],
  ["too-many-files", "files", "StepError.ModelFileLimit"],
  ["store", "file-store", "Error"],
  ["second-save", "file-store", "Error"],
];

describe("#1763: what fails on a tool's answer after the tool has run", () => {
  test.for(REASONS)(
    "%s: paid once, the model reads why and the step goes on",
    async ([fails, reason, error], { app, mockModel }) => {
      desk.fails = fails;
      const script = mockModel(DeskAgent).respondWith(paysUntilTold);

      const result = await execute(app, DeskStart, { text: "pay" }, { includeRecord: true });

      expect(result.output).toEqual({ text: "paid" });
      expect(desk.paid).toEqual(["tool"]);
      expect(script.requests).toHaveLength(2);
      expect(JSON.stringify(script.requests[1])).toContain(`(reason: ${reason})`);
      expect(partsOf(script.requests[1])).toEqual([]);
      expect(desk.withheld).toMatchObject([{ tool: "pay-tool", reason }]);
      expect(logged.filter(({ code }) => code === "tool.answer-withheld")).toMatchObject([
        { level: "error", attributes: { tool: "pay-tool", reason, error } },
      ]);
      const history = await app
        .resolve(ExecutionHistoryRepository)
        .findAllByExecutionId(result.executionId);
      for (const told of [result, history, script.requests, desk.withheld, logged])
        expect(JSON.stringify(told)).not.toContain(PAYER);
    },
  );

  test("a hook on the answer that cancels the thread ends the execution: nothing is paid twice", async ({
    app,
    mockModel,
  }) => {
    desk.onAnswer = () => app.cancel("desk-thread");
    const script = mockModel(DeskAgent).respondWith(paysUntilTold);

    const result = await execute(app, DeskStart, { text: "pay" }, { threadId: "desk-thread" });

    expect(result.status).toBe("cancelled");
    expect(desk.paid).toEqual(["tool"]);
    expect(script.requests).toHaveLength(1);
    expect(desk.withheld).toEqual([]);
  });

  test("an output that does not fit its DTO: the log says where and how, never the value", async ({
    app,
    mockModel,
  }) => {
    desk.fails = "wrong-output";
    mockModel(DeskAgent).respondWith(paysUntilTold);

    await execute(app, DeskStart, { text: "pay" });

    const issues = logged.find(({ code }) => code === "tool.answer-withheld")?.attributes?.issues;
    expect(issues).toContain("receipt: invalid_type");
    expect(issues).not.toContain("seven");
  });

  test("an input that does not fit is a tool error as before: the tool has not run", async ({
    app,
    mockModel,
  }) => {
    const script = mockModel(DeskAgent).thenReturn(
      callTool(PayTool, { amount: 7 as never }),
      replyWith("not paid"),
    );

    const result = await execute(app, DeskStart, { text: "pay" });

    expect(result.output).toEqual({ text: "not paid" });
    expect(JSON.stringify(script.requests[1])).toContain("Tool error: invalid input: amount");
    expect(desk.paid).toEqual([]);
    expect(desk.withheld).toEqual([]);
  });

  test("the log names the hook's interceptor", async ({ app, mockModel }) => {
    desk.fails = "hook";
    mockModel(DeskAgent).respondWith(paysUntilTold);

    await execute(app, DeskStart, { text: "pay" });

    expect(logged.find(({ code }) => code === "tool.answer-withheld")?.attributes).toMatchObject({
      interceptor: "stamping-interceptor",
    });
  });

  test("the searches of a withheld call keep their number of passages, and no passage", async ({
    app,
    mockModel,
  }) => {
    desk.fails = "hook";
    mockModel(DeskAgent).respondWith(paysUntilTold);

    const { retrievals: searches } = await execute(app, DeskStart, { text: "pay" });

    expect(searches).toMatchObject([{ rag: "receipts-rag", callId: "call-1" }]);
    expect(searches[0]?.results).toHaveLength(2);
    expect(JSON.stringify(searches)).not.toContain("receipt of");
  });
});

describe("#1763: the files of a tool's answer in the store", () => {
  test("a cleared answer's file is saved once, and its model reads it", async ({
    app,
    mockModel,
  }) => {
    const script = mockModel(DeskAgent).thenReturn(
      callTool(PayTool, { amount: "seven" }),
      replyWith("paid"),
    );

    const { executionId } = await execute(app, DeskStart, { text: "pay" });

    expect(desk.saved).toMatchObject([{ ownerId: executionId, mediaType: "application/pdf" }]);
    expect(partsOf(script.requests[1]).map(({ sha256 }) => sha256)).toEqual([
      desk.saved[0]?.sha256,
    ]);
  });

  test.for(["hook", "guardrail", "too-many-files"] as const)(
    "%s: a withheld answer's files are never written",
    async (fails, { app, mockModel }) => {
      desk.fails = fails;
      mockModel(DeskAgent).respondWith(paysUntilTold);

      await execute(app, DeskStart, { text: "pay" });

      expect(desk.saved).toEqual([]);
    },
  );

  test("what the store took before it failed belongs to the execution: its erasure finds it", async ({
    app,
    mockModel,
  }) => {
    desk.fails = "second-save";
    mockModel(DeskAgent).respondWith(paysUntilTold);

    const { executionId } = await execute(app, DeskStart, { text: "pay" });

    expect(desk.saved.map(({ ownerId }) => ownerId)).toEqual([executionId]);
  });

  test("a file that is gone when the model is to read it: the model reads that, and the step goes on", async ({
    app,
    mockModel,
  }) => {
    desk.fails = "lost-later";
    const script = mockModel(DeskAgent).respondWith(paysUntilTold);

    const result = await execute(app, DeskStart, { text: "pay" });

    expect(result.output).toEqual({ text: "paid" });
    expect(desk.paid).toEqual(["tool"]);
    expect(JSON.stringify(script.requests[1])).toContain(
      "The files of the result of pay-tool could not be shown to you",
    );
    expect(partsOf(script.requests[1])).toEqual([]);
    expect(logged.filter(({ code }) => code === "tool.files-not-shown")).toMatchObject([
      { level: "error", attributes: { tool: "pay-tool", error: "FileError.Unavailable" } },
    ]);
  });
});

describe("#1763: a file of a tool's answer that the framework cannot take", () => {
  const overTheCap = "list a FileRepository in the providers of @Application";
  const wrongDigest = "a file's sha256 or sizeBytes is not that of its bytes";

  for (const [what, application, fails, advice] of [
    ["over the inline cap with no file store", StorelessDeskApplication, "nothing", overTheCap],
    ["with a digest of other bytes", DeskApplication, "wrong-digest", wrongDigest],
  ] as const)
    testWith(application, { storage: "listed" })(
      `${what}: paid once; the log and the record say what to do, the model does not`,
      async ({ app, mockModel }) => {
        desk.fails = fails;
        const script = mockModel(DeskAgent).respondWith(paysUntilTold);

        const result = await execute(app, DeskStart, { text: "pay" }, { includeRecord: true });

        expect(result.output).toEqual({ text: "paid" });
        expect(desk.paid).toEqual(["tool"]);
        expect(desk.withheld).toMatchObject([{ tool: "pay-tool", reason: "files" }]);
        const read = JSON.stringify(script.requests[1]);
        expect(read).toContain("Do not call it again");
        for (const hidden of [advice, "a.pdf", PAYER]) expect(read).not.toContain(hidden);
        expect(
          logged.find(({ code }) => code === "tool.answer-withheld")?.attributes,
        ).toMatchObject({ advice: expect.stringContaining(advice) as unknown });
        expect(result.record?.toolCalls).toMatchObject([
          { status: "succeeded", output: expect.stringContaining(advice) as unknown },
        ]);
        expect(JSON.stringify(result.record)).not.toContain(PAYER);
      },
    );
});
