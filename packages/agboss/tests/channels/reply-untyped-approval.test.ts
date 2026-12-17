/**
 * #1656 — a `@ToolApproval` with no `input` gates any tool, and its chat-model interpreter reads a
 * reply as an approval role's: the approval prompt and an answer tool that names a decision (approve
 * or refuse), never the question role's prompt and a bare boolean. It cannot lay a correction over a
 * call of unknown shape, so "ok but only up to $500" is not understood — never an approval of the
 * call as it is, never a refusal.
 */
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { beforeEach, describe, expect } from "vitest";
import {
  ReplyDecision,
  withCorrectedCall,
  NOT_UNDERSTOOD_TOOL,
} from "../../src/channels/reply-tools.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { ToolCallTurn } from "../../src/testing/turns.js";
import { ReplyInterpreterNotUnderstoodDto } from "../../src/dto/standard/framework.js";
import {
  BookEntryTool,
  AnyToolReplyInterpreter,
  LedgerApplication,
  LedgerAgent,
  LedgerWorkflowFinish,
  LedgerWorkflowStart,
  ledgerDesk,
  resetLedgerDesk,
} from "../flow/fixtures/untyped-approval.fixture.js";
import { execute } from "../helpers/flow.js";

const test = testWith(LedgerApplication);

beforeEach(resetLedgerDesk);

const clerk = { actor: { id: "clerk-3" } };
const booking = { account: "ann", amountCents: 120_000 };

function pauseId(): string {
  const [ask] = ledgerDesk.asks;
  if (ask === undefined) throw new Error("the desk was not asked");
  return ask.pauseId;
}

interface Schema {
  readonly properties?: Readonly<Record<string, Schema & { readonly enum?: readonly string[] }>>;
  readonly required?: readonly string[];
}

/** The interpreter's answer as a raw move: what a model may send, valid or not. */
const decision = (args: Readonly<Record<string, unknown>>): ToolCallTurn => ({
  kind: "tool-call",
  tool: "answer-tool-call-approval-decision-dto",
  args,
});

describe("#1656: an approval of any tool is read as an approval", () => {
  test("the interpreter is given the approval prompt and a decision tool: approve or refuse, no boolean, no correction", async ({
    app,
    mockModel,
  }) => {
    mockModel(LedgerAgent).thenReturn(callTool(BookEntryTool, booking));
    mockModel(AnyToolReplyInterpreter).thenReturn(
      replyWith(ReplyInterpreterNotUnderstoodDto, { reason: "just looking" }),
    );
    await execute(app, LedgerWorkflowStart, { text: "book ann $1200" });
    await app.resume({ pauseId: pauseId(), reply: "hm" }, clerk).catch(() => undefined);

    const request = mockModel(AnyToolReplyInterpreter).onlyRequest;
    if (request.kind !== "chat") throw new Error("a chat request expected");
    // the approval role's text, not the question role's ("the answer tool with the fields the reply gives")
    expect(request.system).toContain("approve");
    expect(request.system).toContain("refuse");
    expect(request.system).not.toContain("approve-with-changes");
    expect(request.system).not.toContain("the fields the reply gives");
    const byName = new Map(request.tools.map((tool) => [tool.function.name, tool.function]));
    expect([...byName.keys()]).toEqual([
      "answer-tool-call-approval-decision-dto",
      NOT_UNDERSTOOD_TOOL,
    ]);
    const answer = byName.get("answer-tool-call-approval-decision-dto")?.parameters as Schema;
    expect(Object.keys(answer.properties ?? {}).sort()).toEqual(["decision", "reason"]);
    expect(answer.properties?.decision?.enum).toEqual([
      ReplyDecision.Approve,
      ReplyDecision.Refuse,
    ]);
    expect(answer.required).toEqual(["decision"]);
  });

  test("a plain yes approves the call as it is", async ({ app, mockModel }) => {
    mockModel(LedgerAgent).thenReturn(callTool(BookEntryTool, booking), replyWith("Booked."));
    mockModel(AnyToolReplyInterpreter).thenReturn(decision({ decision: "approve" }));
    await execute(app, LedgerWorkflowStart, { text: "book ann $1200" });

    const done = await app.resume({ pauseId: pauseId(), reply: "yes" }, clerk);

    expect(done).toFinishWith(LedgerWorkflowFinish, { text: "Booked." });
    expect(ledgerDesk.bookings).toEqual([booking]);
  });

  test("a no refuses it, with the reason", async ({ app, mockModel }) => {
    mockModel(LedgerAgent).thenReturn(callTool(BookEntryTool, booking), replyWith("Refused."));
    mockModel(AnyToolReplyInterpreter).thenReturn(
      decision({ decision: "refuse", reason: "no budget" }),
    );
    await execute(app, LedgerWorkflowStart, { text: "book ann $1200" });

    await app.resume({ pauseId: pauseId(), reply: "no, we have no budget" }, clerk);

    expect(ledgerDesk.bookings).toEqual([]);
  });

  test("a yes with a limit the call cannot take is not understood: the pause stays pending, nothing is booked", async ({
    app,
    mockModel,
  }) => {
    mockModel(LedgerAgent).thenReturn(callTool(BookEntryTool, booking), replyWith("Booked."));
    mockModel(AnyToolReplyInterpreter).thenReturn(
      decision({ decision: "approve-with-changes", overrideInput: { amountCents: 50_000 } }),
      decision({ decision: "approve" }),
    );
    await execute(app, LedgerWorkflowStart, { text: "book ann $1200" });

    const failed: unknown = await app
      .resume({ pauseId: pauseId(), reply: "ok but only up to $500" }, clerk)
      .catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(PauseError.UninterpretableReply);
    expect(ledgerDesk.bookings).toEqual([]);
    // still pending: a plain yes later approves the call as it is
    const done = await app.resume({ pauseId: pauseId(), reply: "yes, the full amount" }, clerk);
    expect(done).toFinishWith(LedgerWorkflowFinish, { text: "Booked." });
    expect(ledgerDesk.bookings).toEqual([booking]);
  });
});

describe("#1656: withCorrectedCall of an approval that cannot change its call", () => {
  const ask = { tool: "book-entry-tool", arguments: booking };

  test("approve-with-changes is no answer", () => {
    expect(
      withCorrectedCall(
        { decision: "approve-with-changes", overrideInput: { amountCents: 1 } },
        ask,
        false,
      ),
    ).toEqual({ kind: "invalid", reason: "this approval cannot change the call" });
  });

  test("a DTO-shaped answer with a correction is no answer either", () => {
    expect(
      withCorrectedCall({ approved: true, overrideInput: { amountCents: 1 } }, ask, false),
    ).toEqual({
      kind: "invalid",
      reason: "this approval cannot change the call",
    });
  });

  test("approve and refuse read as before", () => {
    expect(withCorrectedCall({ decision: "approve" }, ask, false)).toEqual({
      kind: "answer",
      answer: { approved: true },
    });
    expect(withCorrectedCall({ decision: "refuse", reason: "no" }, ask, false)).toEqual({
      kind: "answer",
      answer: { reason: "no", approved: false },
    });
  });
});
