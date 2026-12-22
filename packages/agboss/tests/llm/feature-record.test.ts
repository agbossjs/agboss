/**
 * #1703 AC2/AC6 (Spec answers 2, 1 and 2 again): the execution record keeps every `decide` call over a feature set
 * as one entry of its step's `decisions` — the set, its version, the model, each feature's answer with the
 * feature's version — never in a cost line; a set the workflow did not declare fails closed before any request.
 */
import { describe, expect } from "vitest";
import { decideWith, replyWith, testWith } from "../../src/testing/index.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { LUNA } from "../judges/fixtures/decision-judged.workflow.js";
import { TaskStart } from "../judges/fixtures/judged.workflow.js";
import { execute } from "../helpers/flow.js";
import {
  DeclaredDeskApplication,
  ToneJudge,
  TONE,
  ToneWriter,
  UndeclaredDeskApplication,
} from "./fixtures/feature-judged.workflow.js";

/** The decisions the writer's step kept, in call order. */
const decisionsOf = (result: Awaited<ReturnType<typeof execute>>) =>
  result.record?.steps.find((one) => one.step.nodeId === "tone-writer-agent")?.decisions ?? [];

const task = { text: "I was charged twice" };

describe("#1703 AC2: the answers of a decision over a set are in the step's record", () => {
  const test = testWith(DeclaredDeskApplication);

  test("AC2: one entry per decide call, each answer with its feature's version", async ({
    app,
    mockModel,
  }) => {
    mockModel(ToneWriter).thenReturn(replyWith("Sorry about that."));
    mockModel(ToneJudge).thenReturn(
      decideWith({ angry: 0.25, topic: "billing", urgency: "high" }),
      decideWith({ angry: 0.5 - 0.125 }),
    );

    const result = await execute(app, TaskStart, task, { includeRecord: true });

    expect(result.status).toBe(ExecutionStatus.Finished);
    const decisions = decisionsOf(result);
    expect(decisions).toHaveLength(2);
    expect(decisions[0]).toMatchObject({
      set: "tone",
      setHash: TONE.hash,
      model: LUNA,
      answers: {
        angry: { hash: TONE.hashes.angry, answer: { type: "boolean", probability: 0.25 } },
        topic: { hash: TONE.hashes.topic, answer: { type: "choice", choice: "billing" } },
        urgency: { hash: TONE.hashes.urgency, answer: { type: "score", score: 2, level: 2 } },
      },
    });
    // the same feature asked twice: the second answer does not overwrite the first
    expect(decisions[1]?.setHash).toBe(TONE.pick({ ids: ["angry"] }).hash);
    expect(decisions[1]?.answers).toEqual({
      angry: { hash: TONE.hashes.angry, answer: { type: "boolean", probability: 0.375 } },
    });
  });

  test("AC2: a cost line stays money only", async ({ app, mockModel }) => {
    mockModel(ToneWriter).thenReturn(replyWith("Fine."));
    mockModel(ToneJudge).thenReturn(
      decideWith({ angry: 0.25, topic: "tech", urgency: "low" }),
      decideWith({ angry: 0.25 }),
    );

    const result = await execute(app, TaskStart, task, { includeRecord: true });

    const lines = [
      ...(result.record?.spend.trace ?? []),
      ...(result.record?.steps.flatMap((one) => one.spend.trace) ?? []),
      ...result.spend.trace,
    ];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toHaveProperty("decision");
      expect(line).not.toHaveProperty("features");
    }
  });
});

describe("#1703 AC6: a set the workflow does not declare fails closed", () => {
  const test = testWith(UndeclaredDeskApplication);

  test("[feature-set.not-declared] before any request to the model", async ({ app, mockModel }) => {
    mockModel(ToneWriter).thenReturn(replyWith("Fine."));

    const run = execute(app, TaskStart, task);

    await expect(run).rejects.toThrow(/\[feature-set\.not-declared\] judge:tone-judge/u);
  });
});
