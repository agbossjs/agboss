/**
 * #866 (decision 149): a model judge's explicit `modelSnapshot` from the profile is in the report's `judges`, so a
 * changed snapshot moves the run's identity even when two reports are compared on their own.
 */
import { afterEach, describe, expect, it } from "vitest";
import { EvalCascade, EvalSuite, evalCase, turn } from "../../src/eval/index.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { replyWith } from "../../src/testing/index.js";
import { judgeKeyOf } from "../../src/testing/scripted-gateway.js";
import type { BuiltApplication } from "../../src/application/create-app.js";
import {
  AnswerGroundedJudge,
  DeskAgent,
  DeskAnswerDto,
  DeskWorkflowStart,
  EvalDeskApplication,
} from "../flow/fixtures/eval-desk.fixture.js";

@EvalSuite({
  name: "judge-snapshot-eval-suite",
  description: "A case judged by a model",
  start: DeskWorkflowStart,
  cascade: EvalCascade.RunAll,
  cases: [
    evalCase({
      name: "judged",
      tenant: { tenantId: "eval-acme", plan: "pro" },
      execution: { userId: "eval-user-1" },
      turns: [turn({ text: "Where is order 9?" })],
      judges: [AnswerGroundedJudge],
    }),
  ],
})
class JudgeSnapshotEvalSuite {}

let environment: TestEnvironment | undefined;

afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

/** The built application with the profile's `judges` entry for the answer judge. */
function profiled(built: BuiltApplication, entry: { model: string; modelSnapshot?: string }) {
  const [workflow] = built.workflows;
  if (workflow === undefined) throw new Error("expected a workflow");
  const { config } = workflow.deps;
  return {
    ...built,
    workflows: [
      {
        ...workflow,
        deps: {
          ...workflow.deps,
          config: { ...config, judges: { "answer-grounded-judge": entry } },
        },
      },
    ],
  };
}

describe("#866: the judges of a report carry the explicit modelSnapshot", () => {
  it("has the snapshot the profile pins for the judge, and none when it pins none", async () => {
    environment = await TestEnvironment.of(EvalDeskApplication);
    environment
      .mockModel(DeskAgent)
      .thenReturn(replyWith(DeskAnswerDto, { text: "Order 9 shipped." }));
    const key = judgeKeyOf("answer-grounded-judge");
    environment.book.name(key, AnswerGroundedJudge.name);
    environment.book.scriptOf(key).thenReturn(replyWith("yes"));
    const built = await environment.newApp();
    const options = { runs: 1, isolateAttempts: false };

    const pinned = await runSuiteOn(
      profiled(built, { model: "test/judge", modelSnapshot: "judge-2026-01-05" }),
      JudgeSnapshotEvalSuite,
      options,
    );
    const unpinned = await runSuiteOn(
      profiled(built, { model: "test/judge" }),
      JudgeSnapshotEvalSuite,
      options,
    );

    expect(pinned.judges).toMatchObject([
      {
        component: "answer-grounded-judge",
        model: "test/judge",
        modelSnapshot: "judge-2026-01-05",
      },
    ]);
    expect(unpinned.judges).toHaveLength(1);
    expect(unpinned.judges?.[0]).not.toHaveProperty("modelSnapshot");
  });
});
