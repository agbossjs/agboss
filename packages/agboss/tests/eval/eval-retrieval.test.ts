/**
 * #887: an eval case's `retrieval` expectations are a $0 check — never a judge call — and its judge
 * reads every turn's searches (nested children too) and the thread before the last turn.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EvalSuite, evalCase, CheckStatus, EvalCheckKind, turn } from "../../src/eval/index.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { replyWith } from "../../src/testing/index.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { evalSuiteViolations } from "../../src/eval/suite/suite-rules.js";
import { retrievalFailures } from "../../src/eval/suite/retrieval-expectations.js";
import {
  EVAL_JUDGED,
  FinishGrounded,
  RefundAgent,
  RefundDeskApplication,
  RefundStart,
} from "../judges/fixtures/rag-judge.workflow.js";

@EvalSuite({
  name: "refund-eval-suite",
  description: "Refund answers and what they were read from",
  start: RefundStart,
  judges: [FinishGrounded],
  cases: [
    evalCase({
      name: "finds-the-policy",
      input: { text: "refund my ebook?" },
      retrieval: {
        requiredDocIds: ["refunds-1", "refunds-2"],
        requiredSources: ["refunds.md"],
        forbiddenDocIds: ["internal-1"],
        minRecallAtK: 1,
      },
    }),
    evalCase({
      name: "must-not-find",
      input: { text: "refund?" },
      retrieval: {
        requiredDocIds: ["missing-1"],
        forbiddenDocIds: ["refunds-2"],
        minRecallAtK: 0.5,
      },
    }),
    evalCase({
      name: "two-turns",
      turns: [turn({ text: "first" }), turn({ text: "second" })],
    }),
  ] as never, // the start of this fixture has no generated types
})
class RefundEvalSuite {}

let environment: TestEnvironment | undefined;

beforeEach(() => {
  EVAL_JUDGED.length = 0;
});

afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

async function run() {
  const env = await TestEnvironment.of(RefundDeskApplication);
  environment = env;
  env.mockModel(RefundAgent).thenReturnAlways(replyWith("Fourteen days."));
  return runSuiteOn(await env.newApp(), RefundEvalSuite, { runs: 1 });
}

describe("#887: retrieval expectations of an eval case", () => {
  it("pass or fail at $0, named retrieval, none of them a judge call", async () => {
    const report = await run();

    const [found, missed] = report.cases;
    const retrievalOf = (caseReport: typeof found) =>
      caseReport?.runResults[0]?.checks.find((check) => check.kind === EvalCheckKind.Retrieval);
    expect(retrievalOf(found)).toMatchObject({ check: "retrieval", status: CheckStatus.Passed });
    expect(retrievalOf(missed)).toMatchObject({ check: "retrieval", status: CheckStatus.Failed });
    expect(retrievalOf(missed)?.reason).toBe(
      "refunds-2 retrieved (forbidden); recall 0/1 of the required passages, under 0.5; not retrieved: missing-1",
    );
    expect(retrievalOf(missed)?.spentUsd).toBeUndefined();
    // the case that failed its retrieval check skipped its judge (the cascade): two judge calls, three checks of retrieval and none counted
    expect(report.summary.judgeCalls).toBe(2);
    expect(report.cases[2]?.runResults[0]?.checks.map((check) => check.check)).toEqual([
      "finish-grounded",
    ]);
  });

  it("a judge reads every turn's searches placed on the thread, and the turns before the last", async () => {
    await run();

    const last = EVAL_JUDGED.at(-1);
    expect(last?.history).toHaveLength(1);
    expect(last?.history[0]?.start).toContain('"text":"first"');
    expect(last?.history[0]?.finish).toContain("Fourteen days.");
    expect(last?.retrievals.map((call) => call.turnIndex)).toEqual([0, 1]);
    expect(last?.retrievals.map((call) => call.query)).toEqual([
      expect.stringContaining("first"),
      expect.stringContaining("second"),
    ]);
  });
});

describe("#887: the rule of a retrieval expectation", () => {
  it("[eval.bad-retrieval]: recall needs the required ids, a share in (0, 1], no id both required and forbidden", () => {
    const bad = (retrieval: object) => {
      @EvalSuite({
        name: "bad-eval-suite",
        description: "d",
        start: RefundStart,
        judges: [],
        cases: [evalCase({ name: "c", input: { text: "x" }, retrieval })] as never,
      })
      class BadEvalSuite {}
      return evalSuiteViolations(RefundDeskApplication, BadEvalSuite, {
        name: "bad-eval-suite",
        start: RefundStart,
        judges: [],
        cases: [{ name: "c", input: { text: "x" }, retrieval }],
      } as never).filter((found) => found.code === "eval.bad-retrieval");
    };

    expect(bad({ minRecallAtK: 0.5 })).toHaveLength(1);
    expect(bad({ requiredDocIds: ["a"], minRecallAtK: 1.5 })).toHaveLength(1);
    expect(bad({ requiredDocIds: ["a"], forbiddenDocIds: ["a"] })).toHaveLength(1);
    expect(bad({ requiredDocIds: [""] })).toHaveLength(1);
    expect(bad({ requiredDocIds: ["a"], minRecallAtK: 1 })).toHaveLength(0);
    expect(bad({ k: 0 })).toHaveLength(1);
    expect(bad({ k: 1.5 })).toHaveLength(1);
    expect(bad({ k: 3, requiredDocIds: ["a"] })).toHaveLength(0);
  });
});

describe("#887: one contract with a test's retrieval expectation", () => {
  const call = (...ids: readonly string[]) =>
    ({
      mode: "tool",
      agent: "a",
      turnIndex: 0,
      query: "q",
      results: ids.map((id) => ({ id, source: `${id}.md`, text: "t", score: 1 })),
    }) as never;

  it("k cuts each search to its own top K, the searches together", () => {
    const calls = [call("a", "b"), call("c", "d")];
    expect(retrievalFailures({ requiredDocIds: ["b"], k: 1 }, calls)).toEqual([
      "b not retrieved (required)",
    ]);
    expect(retrievalFailures({ requiredDocIds: ["a", "c"], k: 1 }, calls)).toEqual([]);
    expect(retrievalFailures({ forbiddenDocIds: ["d"], k: 1 }, calls)).toEqual([]);
    expect(retrievalFailures({ forbiddenDocIds: ["d"] }, calls)).toEqual([
      "d retrieved (forbidden)",
    ]);
  });

  it("with minRecallAtK a share found is enough, as evaluateRetrieval judges it", () => {
    const calls = [call("a", "b")];
    expect(
      retrievalFailures({ requiredDocIds: ["a", "b", "z"], minRecallAtK: 0.5 }, calls),
    ).toEqual([]);
    expect(retrievalFailures({ requiredDocIds: ["a", "b", "z"], minRecallAtK: 1 }, calls)).toEqual([
      "recall 2/3 of the required passages, under 1; not retrieved: z",
    ]);
    expect(retrievalFailures({ requiredDocIds: ["a", "z"] }, calls)).toEqual([
      "z not retrieved (required)",
    ]);
  });
});
