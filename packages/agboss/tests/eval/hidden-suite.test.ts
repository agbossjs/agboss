/**
 * #1468: the suite as it runs on a hidden set takes over an allow-list of options and nothing else — no dataset, no pin of a hidden
 * set, no cassette — and a suite that records a cassette is refused, so no hidden prompt or answer is ever written to disk.
 */
import { describe, expect, it } from "vitest";
import { EvalSuite, evalCase } from "../../src/eval/index.js";
import {
  evalSuiteOf,
  hiddenSuiteOf,
  HoldoutRefusal,
  HoldoutUnavailableError,
} from "../../src/internal.js";
import { AskWorkflowStart, LookupAgent } from "../flow/fixtures/evals.fixture.js";

const CASES = [{ name: "hidden-a", input: "CANARY-hidden" }];

@EvalSuite({
  name: "node-eval-suite",
  description: "a node",
  target: LookupAgent,
  runs: 2,
  pareto: { maxCostDelta: 0.5 },
  holdoutReference: "holdout:sha256:abc",
  holdoutBudget: 3,
  holdoutMaxGap: 0.2,
  casesFrom: "./cases.jsonl",
  toolCassette: "./x.tool-cassette.json",
  modelCassette: { dir: "./__snapshots__", mode: "replay" },
  cases: [evalCase({ name: "visible", input: "Where is order 7?" })],
})
class NodeSuite {}

@EvalSuite({
  name: "workflow-eval-suite",
  start: AskWorkflowStart,
  cases: [],
})
class WorkflowSuite {}

const recording = (mode: "record" | "auto" | "record-stale" | undefined) => {
  @EvalSuite({
    name: "recording-eval-suite",
    target: LookupAgent,
    modelCassette: mode === undefined ? { dir: "./c" } : { dir: "./c", mode },
    cases: [],
  })
  class Recording {}
  return Recording;
};

describe("hiddenSuiteOf", () => {
  it("carries over the allow-list and nothing else: the hidden cases only, no dataset, no pin, no cassette", () => {
    const clone = hiddenSuiteOf(NodeSuite, CASES);
    const meta = clone === undefined ? undefined : evalSuiteOf(clone);

    expect(meta).toMatchObject({
      name: "node-eval-suite",
      description: "a node",
      target: LookupAgent,
      runs: 2,
      pareto: { maxCostDelta: 0.5 },
      cases: CASES,
    });
    for (const key of [
      "casesFrom",
      "holdoutReference",
      "holdoutBudget",
      "holdoutMaxGap",
      "toolCassette",
      "modelCassette",
    ])
      expect(meta, key).not.toHaveProperty(key);
    expect(clone?.name).toBe(NodeSuite.name);
  });

  it("leaves the suite the project wrote as it is", () => {
    hiddenSuiteOf(NodeSuite, CASES);

    expect(evalSuiteOf(NodeSuite)).toMatchObject({
      holdoutReference: "holdout:sha256:abc",
      casesFrom: ["./cases.jsonl"],
    });
    expect(evalSuiteOf(NodeSuite)?.cases.map((one) => one.name)).toEqual(["visible"]);
  });

  it("a suite of a workflow keeps its start", () => {
    const clone = hiddenSuiteOf(WorkflowSuite, []);

    expect(clone === undefined ? undefined : evalSuiteOf(clone)).toMatchObject({
      name: "workflow-eval-suite",
      start: AskWorkflowStart,
    });
  });

  it.each([["record"], ["auto"], ["record-stale"], [undefined]] as const)(
    "a model cassette that can record (%s) is refused with a code, before anything is written",
    (mode) => {
      expect(() => hiddenSuiteOf(recording(mode), CASES)).toThrow(HoldoutUnavailableError);
      try {
        hiddenSuiteOf(recording(mode), CASES);
      } catch (error) {
        expect((error as HoldoutUnavailableError).reason).toBe(HoldoutRefusal.RecordsCassette);
      }
    },
  );

  it("a class that is no suite has no clone", () => {
    expect(
      hiddenSuiteOf(
        class Plain {
          readonly x = 1;
        },
        CASES,
      ),
    ).toBeUndefined();
  });
});
