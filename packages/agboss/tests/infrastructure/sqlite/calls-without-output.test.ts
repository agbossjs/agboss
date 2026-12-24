/**
 * #1923: a tool call that gave no output has no `output` in its JSON. What a store kept of such a call is read back: the
 * history of its execution, and the paused run that a new instance continues.
 */
import { describe, expect, it } from "vitest";
import { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { executionHistoryRecordOfJson } from "../../../src/infrastructure/stored-history.js";
import { recordOf } from "../../../src/testing/contracts/execution-history-data.js";
import { a2aCallsOf, stepOf } from "../../../src/testing/contracts/execution-history-calls-data.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { callTool, replyWith, testWith } from "../../../src/testing/index.js";
import type { TestApp } from "../../../src/testing/test-app.js";
import { answerOf, execute } from "../../helpers/flow.js";
import {
  AskedTool,
  BrokenTool,
  CallsApplication,
  CallsStart,
  FirstAgent,
  NoteDto,
  SecondAgent,
} from "./fixtures/calls-without-output.application.js";
import { sqliteFilePerTest } from "./fixtures/sqlite.workflow.js";

sqliteFilePerTest();
const test = testWith(CallsApplication, { storage: "listed" });
const ASKED = { text: "go" };
const NOTE = { note: "closed" };
const AT = { threadId: "calls" };

const callsKeptBy = async (app: TestApp) => {
  const kept = await app
    .resolve(ExecutionHistoryRepository)
    .findAllByTenantIdAndThreadId("default", AT.threadId);
  return kept.map(({ status, toolCalls }) => ({ status, toolCalls }));
};

describe("#1923: the kept record of a tool call with no output", () => {
  test("a call whose tool threw: the history is read back", async ({ app, mockModel }) => {
    mockModel(FirstAgent).thenReturn(callTool(BrokenTool, ASKED), replyWith(NoteDto, NOTE));
    mockModel(SecondAgent).thenReturn(replyWith("done"));

    const result = await execute(app, CallsStart, ASKED, AT);

    const error = { name: "Error", message: "the desk is closed" };
    expect(await callsKeptBy(app)).toMatchObject([
      { status: "finished", toolCalls: [{ status: "failed", output: undefined, error }] },
    ]);
    expect((await callsKeptBy(app))[0]?.toolCalls).toEqual(result.toolCalls);
  });

  test("a call a person declined: the history is read back", async ({ app, mockModel }) => {
    mockModel(FirstAgent).thenReturn(replyWith(NoteDto, NOTE));
    mockModel(SecondAgent).thenReturn(callTool(AskedTool, ASKED), replyWith("declined"));

    const paused = await execute(app, CallsStart, ASKED, AT);
    await app.resume(answerOf(paused, { approved: false }));

    expect(await callsKeptBy(app)).toMatchObject([
      { status: "finished", toolCalls: [{ status: "declined", output: undefined }] },
    ]);
  });

  test("a run that waits after a failed call: a new instance reads it, and its answer finishes the run", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    mockModel(FirstAgent).thenReturn(callTool(BrokenTool, ASKED), replyWith(NoteDto, NOTE));
    mockModel(SecondAgent).thenReturn(callTool(AskedTool, ASKED), replyWith("done"));

    const paused = await execute(app, CallsStart, ASKED, AT);
    const restarted = await recoverApp();
    const done = await restarted.resume(answerOf(paused, { approved: true }));

    expect(done.output).toEqual({ text: "done" });
    expect((await callsKeptBy(restarted))[0]?.toolCalls.map(({ status }) => status)).toEqual([
      "failed",
      "succeeded",
    ]);
  });
});

describe("#1923: a history row as 0.1.3 wrote it", () => {
  const row = (call: object): unknown =>
    JSON.parse(
      JSON.stringify({
        ...recordOf("e1"),
        toolCalls: [
          {
            step: stepOf("broken-tool", ComponentKind.Tool, 1, "call-1"),
            input: { text: "go" },
            isResultTruncated: false,
            startedAt: "2026-01-05T09:00:01.000Z",
            endedAt: "2026-01-05T09:00:02.000Z",
            ...call,
          },
        ],
      }),
    );

  it("a call with no `output` key is read with `output: undefined`", () => {
    const [call] = executionHistoryRecordOfJson(row({ status: "failed" })).toolCalls;

    expect(call).toHaveProperty("output", undefined);
    expect(call?.status).toBe("failed");
  });

  it("an output that is null stays null", () => {
    const { toolCalls } = executionHistoryRecordOfJson(row({ status: "succeeded", output: null }));

    expect(toolCalls[0]?.output).toBeNull();
  });
});

describe("#1923: the stored record of an A2A call that was given nothing", () => {
  it("untyped code may pass no input: the history is read, with `input: undefined`", () => {
    const a2aCalls = a2aCallsOf("where?").map((call) => ({ ...call, input: undefined }));
    const kept: unknown = JSON.parse(JSON.stringify({ ...recordOf("e1"), a2aCalls }));

    const read = executionHistoryRecordOfJson(kept).a2aCalls;

    expect(read).toEqual(a2aCalls);
    expect(read?.[0]).toHaveProperty("input", undefined);
  });
});
