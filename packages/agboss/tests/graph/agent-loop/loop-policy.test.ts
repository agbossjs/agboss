/**
 * #1525 AC1 — an `@Agent`'s declared `loopPolicy`: the call at `identicalCalls.remindAt` — the same tool
 * with the same arguments, back to back, across a ping-pong or inside one move, key order ignored — is
 * not run and the model reads a trusted reminder; the one at `failAt` fails the run with
 * `LimitError.ToolSpin` and its spend, before any approver is asked; a tool refused or failing call
 * after call gets a reminder beside its own guide from `consecutiveErrors.remindAt` and fails the run
 * at `failAt`; ignored tools, a window and a workflow's default; an agent with no policy runs unchanged.
 */
import { beforeEach, describe, expect } from "vitest";
import { LimitError, ToolCallStatus, ToolSpinReason } from "../../../src/index.js";
import { totalCost } from "../../../src/finops/usage.js";
import type { ShownContent } from "../../../src/models/messages.js";
import { callTool, callTools, replyWith, testWith } from "../../../src/testing/index.js";
import type { ModelRequest } from "../../../src/testing/model-script.js";
import {
  spinErrorsReminder,
  spinIdenticalReminder,
  spinSkippedMessage,
} from "../../../src/prompts/agents.js";
import { reminderTokenOf } from "../../../src/graph/agent-loop/deps.js";
import { answerOf, execute } from "../../helpers/flow.js";
import {
  DefaultedAgent,
  DefaultedStart,
  FetchTool,
  FlakyTool,
  GuardedAgent,
  GuardedStart,
  LenientAgent,
  LenientStart,
  PlainAgent,
  PlainStart,
  PublishTool,
  SearchTool,
  SpinAgent,
  SpinApplication,
  SpinStart,
  WindowedAgent,
  WindowedStart,
  toolRuns,
} from "./fixtures/loop-policy.fixture.js";

const test = testWith(SpinApplication);

/** The token of a test's first reminder: the second id its generator mints (the thread is the first). */
const TOKEN = reminderTokenOf("thread-2");

const textOf = (content: ShownContent): string =>
  typeof content === "string" ? content : JSON.stringify(content);

/** The tool messages a chat request carries, in order. */
function toolTextsOf(requests: readonly ModelRequest[], index: number): string[] {
  const request = requests[index];
  if (request?.kind !== "chat") throw new Error(`expected chat request ${String(index)}`);
  return request.messages.filter((line) => line.role === "tool").map((line) => textOf(line.text));
}

/** The last tool message a chat request carries. */
const lastToolTextOf = (requests: readonly ModelRequest[], index: number): string | undefined =>
  toolTextsOf(requests, index).at(-1);

const reminder = (text: string): string =>
  `<system-reminder token="${TOKEN}">\n${text}\n</system-reminder>`;

const data = (origin: string, status: string, content: string): string =>
  `<tool-data origin="${origin}" status="${status}">\n${content}\n</tool-data>`;

/** The tool message of a call the loop did not run for its spin. */
const skipped = (tool: string, count: number, failAt: number): string =>
  `${data(`tool:${tool}`, "refused", spinSkippedMessage(tool, count))}\n${reminder(spinIdenticalReminder(tool, count, failAt))}`;

const runsOf = (tool: string): number => toolRuns.get(tool) ?? 0;

/** The failure a run ended with. */
async function failureOf(run: Promise<unknown>): Promise<LimitError.ToolSpin> {
  const failure = await run.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(failure instanceof LimitError.ToolSpin)) throw new Error("expected LimitError.ToolSpin");
  return failure;
}

beforeEach(() => {
  toolRuns.clear();
});

describe("#1525 AC1: identicalCalls", () => {
  test("short-circuits ping-pong at remindAt & fails at failAt", async ({ app, mockModel }) => {
    const agent = mockModel(SpinAgent).thenReturn(
      callTool(SearchTool, { query: "x" }),
      callTool(FetchTool, { id: "2" }),
      callTool(SearchTool, { query: "x" }),
      callTool(SearchTool, { query: "x" }),
    );

    const failure = await failureOf(execute(app, SpinStart, { text: "find x" }));

    expect(runsOf("search-tool")).toBe(1);
    expect(runsOf("fetch-tool")).toBe(1);
    expect(lastToolTextOf(agent.requests, 3)).toBe(skipped("search-tool", 2, 3));
    expect(failure).toMatchObject({
      code: "limit.tool-spin",
      agent: "spin-agent",
      tool: "search-tool",
      reason: ToolSpinReason.IdenticalCall,
      count: 3,
      limit: 3,
      actual: 3,
      key: "agents.spin-agent.loopPolicy.identicalCalls",
      path: ["spin-workflow-start", "spin-agent"],
    });
    expect(failure.message).toBe(
      "spin-agent called search-tool 3 times with the same arguments; its loopPolicy fails at 3",
    );
    // every model call of the loop is in the spend the error carries
    expect(failure.usage.map((record) => record.caller)).toEqual([
      "spin-agent",
      "spin-agent",
      "spin-agent",
      "spin-agent",
    ]);
    expect(failure.spentUsd).toBe(totalCost(failure.usage));
    expect(agent.requests).toHaveLength(4);
  });

  test("an omitted loopPolicy runs unchanged up to maxToolCalls", async ({ app, mockModel }) => {
    const agent = mockModel(PlainAgent).thenReturn(
      callTool(SearchTool, { query: "x" }),
      callTool(SearchTool, { query: "x" }),
      callTool(SearchTool, { query: "x" }),
      callTool(SearchTool, { query: "x" }),
      replyWith("Found."),
    );

    const result = await execute(app, PlainStart, { text: "find x" });

    expect(result.output).toEqual({ text: "Found." });
    expect(runsOf("search-tool")).toBe(4);
    expect(lastToolTextOf(agent.requests, 4)).toBe('{"hits":"hits for x"}');
  });

  test("duplicates inside one move: the second is answered, the third fails the move before any runs", async ({
    app,
    mockModel,
  }) => {
    mockModel(SpinAgent).thenReturn(
      callTools(
        callTool(SearchTool, { query: "x" }),
        callTool(SearchTool, { query: "x" }),
        callTool(SearchTool, { query: "x" }),
      ),
    );

    const failure = await failureOf(execute(app, SpinStart, { text: "find x" }));

    expect(failure).toMatchObject({ count: 3, reason: ToolSpinReason.IdenticalCall });
    expect(runsOf("search-tool")).toBe(0);
  });

  test("two duplicates in one move: the first runs, the second is answered by the loop", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(SpinAgent).thenReturn(
      callTools(callTool(SearchTool, { query: "x" }), callTool(SearchTool, { query: "x" })),
      replyWith("Found."),
    );

    const result = await execute(app, SpinStart, { text: "find x" });

    expect(runsOf("search-tool")).toBe(1);
    expect(toolTextsOf(agent.requests, 1)).toEqual([
      data("tool:search-tool", "ok", '{"hits":"hits for x"}'),
      skipped("search-tool", 2, 3),
    ]);
    expect(result.toolCalls.map((call) => call.status)).toEqual([
      ToolCallStatus.Succeeded,
      ToolCallStatus.Replied,
    ]);
  });

  test("the arguments' key order does not matter; other arguments are another call", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(SpinAgent).thenReturn(
      callTool(SearchTool, { query: "x", lang: "en" }),
      callTool(SearchTool, { lang: "en", query: "x" }),
      callTool(SearchTool, { query: "y", lang: "en" }),
      replyWith("Found."),
    );

    await execute(app, SpinStart, { text: "find x" });

    expect(lastToolTextOf(agent.requests, 2)).toBe(skipped("search-tool", 2, 3));
    expect(runsOf("search-tool")).toBe(2);
  });

  test("a call the policy is about to answer never pages its approver", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(SpinAgent).thenReturn(
      callTool(PublishTool, { id: "7" }),
      callTool(PublishTool, { id: "7" }),
      replyWith("Published."),
    );

    const paused = await execute(app, SpinStart, { text: "publish 7" });
    expect(paused.pending).toHaveLength(1);
    const result = await app.resume(answerOf(paused, { approved: true }));

    expect(result.pending).toEqual([]);
    expect(result.output).toEqual({ text: "Published." });
    expect(runsOf("publish-tool")).toBe(1);
    expect(lastToolTextOf(agent.requests, 2)).toBe(skipped("publish-tool", 2, 3));
  });

  test("an ignored tool is never counted", async ({ app, mockModel }) => {
    mockModel(LenientAgent).thenReturn(
      callTool(SearchTool, { query: "x" }),
      callTool(SearchTool, { query: "x" }),
      callTool(SearchTool, { query: "x" }),
      replyWith("Found."),
    );

    const result = await execute(app, LenientStart, { text: "find x" });

    expect(result.output).toEqual({ text: "Found." });
    expect(runsOf("search-tool")).toBe(3);
  });

  test("windowSize: only the latest calls are counted", async ({ app, mockModel }) => {
    mockModel(WindowedAgent).thenReturn(
      callTool(SearchTool, { query: "x" }),
      callTool(FetchTool, { id: "1" }),
      callTool(SearchTool, { query: "x" }),
      callTool(SearchTool, { query: "x" }),
    );

    const failure = await failureOf(execute(app, WindowedStart, { text: "find x" }));

    expect(failure).toMatchObject({ agent: "windowed-agent", count: 2, limit: 2 });
    expect(runsOf("search-tool")).toBe(2);
  });

  test("a workflow's default policy guards an agent that declares none", async ({
    app,
    mockModel,
  }) => {
    mockModel(DefaultedAgent).thenReturn(
      callTool(SearchTool, { query: "x" }),
      callTool(SearchTool, { query: "x" }),
    );

    const failure = await failureOf(execute(app, DefaultedStart, { text: "find x" }));

    expect(failure).toMatchObject({ agent: "defaulted-agent", count: 2, limit: 2 });
  });

  test("LimitError.ToolSpin is taken by .onError(LimitError.ToolSpin, …)", async ({
    app,
    mockModel,
  }) => {
    mockModel(GuardedAgent).thenReturn(
      callTool(SearchTool, { query: "x" }),
      callTool(SearchTool, { query: "x" }),
      callTool(SearchTool, { query: "x" }),
    );

    const result = await execute(app, GuardedStart, { text: "find x" });

    expect(result.output).toEqual({ text: "find x" });
    expect(result.handledErrors.map((handled) => handled.error.code)).toEqual(["limit.tool-spin"]);
  });
});

describe("#1525 AC1: consecutiveErrors", () => {
  test("a reminder beside the tool's own guide at remindAt, LimitError.ToolSpin at failAt", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(SpinAgent).thenReturn(
      callTool(FlakyTool, { attempt: 1 }),
      callTool(FlakyTool, { attempt: 2 }),
      callTool(FlakyTool, { attempt: 3 }),
      callTool(FlakyTool, { attempt: 4 }),
    );

    const failure = await failureOf(execute(app, SpinStart, { text: "try" }));

    expect(runsOf("flaky-tool")).toBe(4);
    expect(lastToolTextOf(agent.requests, 2)).toBe(
      `${data("tool:flaky-tool", "refused", "Tool refused the call: busy")}\n${reminder("Try later.")}`,
    );
    expect(lastToolTextOf(agent.requests, 3)).toBe(
      `${data("tool:flaky-tool", "error", "Tool error: the service is down")}\n${reminder(spinErrorsReminder("flaky-tool", 3, 4))}`,
    );
    expect(failure).toMatchObject({
      reason: ToolSpinReason.ConsecutiveErrors,
      tool: "flaky-tool",
      count: 4,
      limit: 4,
      key: "agents.spin-agent.loopPolicy.consecutiveErrors",
    });
    expect(failure.message).toBe(
      "spin-agent called flaky-tool 4 times refused or failing in a row; its loopPolicy fails at 4",
    );
  });

  test("an ok call of the tool starts the streak again", async ({ app, mockModel }) => {
    mockModel(SpinAgent).thenReturn(
      callTool(FlakyTool, { attempt: 1 }),
      callTool(FlakyTool, { attempt: 3 }),
      callTool(FlakyTool, { attempt: 100 }),
      callTool(FlakyTool, { attempt: 5 }),
      callTool(FlakyTool, { attempt: 7 }),
      callTool(FlakyTool, { attempt: 9 }),
      replyWith("Gave up."),
    );

    const result = await execute(app, SpinStart, { text: "try" });

    expect(result.output).toEqual({ text: "Gave up." });
    expect(runsOf("flaky-tool")).toBe(6);
  });

  test("another tool's success between failures does not end the streak", async ({
    app,
    mockModel,
  }) => {
    mockModel(SpinAgent).thenReturn(
      callTool(FlakyTool, { attempt: 1 }),
      callTool(SearchTool, { query: "a" }),
      callTool(FlakyTool, { attempt: 3 }),
      callTool(SearchTool, { query: "b" }),
      callTool(FlakyTool, { attempt: 5 }),
      callTool(FlakyTool, { attempt: 7 }),
    );

    const failure = await failureOf(execute(app, SpinStart, { text: "try" }));

    expect(failure).toMatchObject({ tool: "flaky-tool", count: 4 });
  });
});
