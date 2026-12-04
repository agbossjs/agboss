/**
 * #864 `--concurrency`: up to N cases run at once, each on a worker of its own (`worker-1` …), every
 * attempt on an instance of its own; the report is the one a single worker gives, and a shared meter
 * counts what all of them spend.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  EvalCascade,
  EvalRunMode,
  EvalSuite,
  evalCase,
  toolCall,
  turn,
  type EvalAttempt,
} from "../../src/eval/index.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { SpendMeter } from "../../src/eval/run/spend-meter.js";
import { EvalWorkers } from "../../src/eval/run/eval-workers.js";
import { builtForEvalOf } from "../../src/eval/run/attempt-isolation.js";
import type { BuiltApplication } from "../../src/application/create-app.js";
import { usd } from "../../src/units/index.js";
import { AskWorkflowStart, EvalsApplication, LookupTool } from "../flow/fixtures/evals.fixture.js";

const started: EvalAttempt[] = [];
let inFlight = 0;
let mostAtOnce = 0;

const lookup = (name: string) =>
  evalCase({
    name,
    turns: [turn({ text: "Where is order 7?" })],
    tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
  });

@EvalSuite({
  name: "parallel-eval-suite",
  start: AskWorkflowStart,
  cascade: EvalCascade.RunAll,
  beforeAttempt: async (attempt) => {
    started.push(attempt);
    inFlight += 1;
    mostAtOnce = Math.max(mostAtOnce, inFlight);
    // long enough for the other worker to start its case while this one is still in flight
    await new Promise((done) => setTimeout(done, 20));
  },
  afterAttempt: () => {
    inFlight -= 1;
  },
  cases: [lookup("one"), lookup("two"), lookup("three"), lookup("four")],
})
class ParallelEvalSuite {}

const built: BuiltApplication[] = [];

/** The evals fixture's application: its model answers by the request, so no order of attempts changes an answer. */
async function evalApp(): Promise<BuiltApplication> {
  const one = await builtForEvalOf(EvalsApplication, { processEnv: {} }, "parallel-eval-suite");
  built.push(one);
  return one;
}

afterEach(async () => {
  await Promise.all(built.splice(0).map((one) => one.app.close()));
  started.length = 0;
  inFlight = 0;
  mostAtOnce = 0;
});

describe("#864: runSuiteOn with --concurrency", () => {
  it("runs two cases at once on workers worker-1 and worker-2, and reports them in the suite's order", async () => {
    const app = await evalApp();

    const report = await runSuiteOn(app, ParallelEvalSuite, { concurrency: 2 });

    expect(mostAtOnce).toBe(2);
    expect(new Set(started.map((attempt) => attempt.workerId))).toEqual(
      new Set(["worker-1", "worker-2"]),
    );
    expect(report.cases.map((one) => one.name)).toEqual(["one", "two", "three", "four"]);
    expect(report.cases.every((one) => one.passed === 1)).toBe(true);
  });

  it("with one worker (the default) no two attempts overlap and every one is on worker-1", async () => {
    const app = await evalApp();

    await runSuiteOn(app, ParallelEvalSuite, {});

    expect(mostAtOnce).toBe(1);
    expect(new Set(started.map((attempt) => attempt.workerId))).toEqual(new Set(["worker-1"]));
  });

  it("a pool given by the caller is the one the suite runs on: N for the attempts of all its suites", async () => {
    const app = await evalApp();
    const workers = new EvalWorkers(3);

    await runSuiteOn(app, ParallelEvalSuite, { workers });

    expect(mostAtOnce).toBe(3);
  });

  it("a shared meter counts the spend of every worker: the limit stops the cases that have not started", async () => {
    const app = await evalApp();
    const meter = new SpendMeter({ maxSpendUsd: usd(0) });

    const report = await runSuiteOn(app, ParallelEvalSuite, {
      concurrency: 2,
      mode: EvalRunMode.StabilityMeasurement,
      runs: 1,
      meter,
    });

    expect(report.cases.every((one) => one.executed === 0)).toBe(true);
    expect(report.budget?.exceeded).toBe("spend");
    expect(started).toEqual([]);
  });

  it("more than one at once with isolateAttempts: false is refused", async () => {
    const app = await evalApp();

    await expect(
      runSuiteOn(app, ParallelEvalSuite, { concurrency: 2, isolateAttempts: false }),
    ).rejects.toThrow("more than one case at once needs isolateAttempts");
  });
});
