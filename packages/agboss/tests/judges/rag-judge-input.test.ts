/**
 * #887: a judge reads what the agent's knowledge bases gave it — the context-mode passages and the
 * model's own searches, each with its `id` — and the thread's earlier turns; the result and the
 * record hold the same searches; `testUnit(Judge)` needs neither.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { JudgeVerdict, type RagCallRecord } from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";
import { callTool, replyWith, testUnit, testWith } from "../../src/testing/index.js";
import { ragCallsOf, RagCallMode, retrievalsOfTree } from "../../src/flow/runtime/rag-calls.js";
import { execute } from "../helpers/flow.js";
import {
  JUDGED,
  Policies,
  PolicyGrounded,
  RefundAgent,
  RefundDeskApplication,
  RefundStart,
  SearchPolicies,
} from "./fixtures/rag-judge.workflow.js";

beforeEach(() => {
  JUDGED.length = 0;
});

/** The input the judge was given on its `index`th run. */
function judgedAt(index: number): (typeof JUDGED)[number] {
  const input = JUDGED.at(index);
  if (input === undefined) throw new Error(`the judge ran ${String(JUDGED.length)} times`);
  return input;
}

describe("a judge's retrievals and history", () => {
  const test = testWith(RefundDeskApplication);

  test("holds the context passages, then the tool's searches, each with its id, in the order they ran", async ({
    app,
    mockModel,
  }) => {
    mockModel(RefundAgent)
      .thenReturn(callTool(SearchPolicies, { query: "digital" }))
      .thenReturn(replyWith("No refunds on digital goods."));

    const result = await execute(app, RefundStart, { text: "refund my ebook?" });

    const input = judgedAt(0);
    const [context, searched] = input.retrievals;
    expect(input.retrievals.map(({ mode, rag, query }) => ({ mode, rag, query }))).toEqual([
      {
        mode: RagCallMode.Context,
        rag: "policies",
        query: expect.stringContaining("refund my ebook?"),
      },
      { mode: RagCallMode.Tool, rag: "policies", query: "digital" },
    ]);
    expect(input.retrievals.flatMap((call) => call.results.map((hit) => hit.id))).toEqual([
      "refunds-1",
      "refunds-2",
      "refunds-1",
      "refunds-2",
    ]);
    expect(searched).toMatchObject({ agent: "refund-agent", callId: expect.any(String) });
    expect(context).not.toHaveProperty("callId");
    expect(ragCallsOf(Policies, input.retrievals)).toHaveLength(2);
    expect(input.history).toEqual([]);
    // the result holds what the judge read
    expect(result.retrievals).toEqual(input.retrievals);
    expect(retrievalsOfTree(result)).toEqual(result.retrievals);
  });

  test("the history is the thread's earlier turns, and each search carries its turn's place", async ({
    app,
    mockModel,
  }) => {
    mockModel(RefundAgent).thenReturn(replyWith("First answer.")).thenReturn(replyWith("Second."));

    const first = await execute(app, RefundStart, { text: "one" });
    await execute(app, RefundStart, { text: "two" }, { threadId: first.threadId });

    const [turnOne, turnTwo] = [judgedAt(0), judgedAt(1)];
    expect(turnTwo.history).toHaveLength(1);
    expect(turnTwo.history[0]).toMatchObject({
      start: expect.stringContaining('"text":"one"'),
      finish: expect.stringContaining("First answer."),
    });
    expect(turnTwo.retrievals.map((call) => call.turnIndex)).toEqual([1]);
    expect(turnOne.retrievals.map((call) => call.turnIndex)).toEqual([0]);
  });

  it("testUnit(Judge) defaults both to []: a test written before them needs no edit", async () => {
    const runJudge = testUnit(PolicyGrounded);

    const run = await runJudge({
      output: { text: "ok" },
      variant: PlainTextDto,
      task: "t",
      attempt: 0,
    });
    const given: readonly RagCallRecord[] = [];
    await runJudge({
      output: { text: "ok" },
      variant: PlainTextDto,
      task: "t",
      attempt: 0,
      retrievals: given,
      history: [],
    });

    expect(run.output).toEqual(JudgeVerdict.passed());
    expect(judgedAt(0)).toMatchObject({ retrievals: [], history: [] });
  });
});
