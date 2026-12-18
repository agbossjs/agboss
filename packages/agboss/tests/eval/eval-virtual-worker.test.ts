/**
 * #884 (decisions 54, 61): an eval attempt is one instance with in-memory stores, and has a virtual worker of
 * its own — so a child with `ChildPlacement.OtherWorker`, which never runs on its launcher, finds a worker
 * to claim it, nothing is forked for an `IsolatedWorker` one, and with `--concurrency` above 1 a child queued
 * in one attempt never wakes another's workers.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EvalCascade, EvalSuite, evalCase } from "../../src/eval/index.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { builtForEvalOf } from "../../src/eval/run/attempt-isolation.js";
import type { BuiltApplication } from "../../src/application/create-app.js";
import {
  inOwnChildSignals,
  remoteChildSignals,
} from "../../src/flow/runtime/remote/remote-child-signals.js";
import { Application } from "../../src/application/application.js";
import { ChildPlacement, Workflow, WorkflowStart, Ttl } from "../../src/index.js";
import { seconds, days } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { ItemDto } from "../flow/runtime/fixtures/fan-out.workflow.js";
import {
  OtherWorkerApplication,
  OtherWorkerItemWorkflow,
  OtherWorkerItemWorkflowFinish,
  OtherWorkerRootWorkflowStart,
  otherLog,
} from "../flow/runtime/fixtures/other-worker.workflow.js";

const item = (name: string) => ({ name, delay: 0, outcome: "ok" });

/** A child that is itself an OtherWorker child and launches another: parent → C1 → C2 (decision 101: one virtual instance id per attempt, whatever the depth). */
@WorkflowStart({
  name: "nested-other-worker-mid-workflow-start",
  description: "One item",
  input: ItemDto,
})
class NestedMidWorkflowStart {}

@Workflow({
  name: "nested-other-worker-mid-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  placement: ChildPlacement.OtherWorker,
  flow: [
    onStart(NestedMidWorkflowStart)
      .toWorkflow(OtherWorkerItemWorkflow)
      .toFinish(OtherWorkerItemWorkflowFinish),
  ],
})
class NestedMidWorkflow {}

@WorkflowStart({
  name: "nested-other-worker-root-workflow-start",
  description: "One item",
  input: ItemDto,
})
class NestedRootWorkflowStart {}

@Workflow({
  name: "nested-other-worker-root-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(NestedRootWorkflowStart)
      .toWorkflow(NestedMidWorkflow)
      .toFinish(OtherWorkerItemWorkflowFinish),
  ],
})
class NestedRootWorkflow {}

@Application({
  name: "nested-other-worker-application",
  version: "1.0.0",
  workflows: [NestedRootWorkflow],
  executionLimits: { childClaimTimeout: seconds(5) },
  budgets: TEST_BUDGETS,
})
class NestedOtherWorkerApplication {}

@EvalSuite({
  name: "nested-other-worker-eval-suite",
  start: NestedRootWorkflowStart,
  cascade: EvalCascade.RunAll,
  cases: [evalCase({ name: "deep", input: item("n") } as never)],
})
class NestedOtherWorkerEvalSuite {}

@EvalSuite({
  name: "other-worker-eval-suite",
  start: OtherWorkerRootWorkflowStart,
  cascade: EvalCascade.RunAll,
  cases: [
    evalCase({ name: "one", input: item("a") } as never),
    evalCase({ name: "two", input: item("b") } as never),
    evalCase({ name: "three", input: item("c") } as never),
  ],
})
class OtherWorkerEvalSuite {}

const built: BuiltApplication[] = [];

async function evalApp(): Promise<BuiltApplication> {
  const one = await builtForEvalOf(
    OtherWorkerApplication,
    { processEnv: {} },
    "other-worker-eval-suite",
  );
  built.push(one);
  return one;
}

beforeEach(() => {
  otherLog.ranOn = [];
});

afterEach(async () => {
  await Promise.all(built.splice(0).map((one) => one.app.close()));
});

describe("#884: the virtual worker of an attempt", () => {
  it("claims an OtherWorker child, which the attempt's own instance never would: the parent's step ends in the child's finish", async () => {
    const app = await evalApp();

    const report = await runSuiteOn(app, OtherWorkerEvalSuite, {});

    expect(report.cases.every((one) => one.passed === 1)).toBe(true);
    // each child ran once, on the virtual worker — without it the parent's step would wait out childClaimTimeout (5 s) and fail
    expect(otherLog.ranOn).toHaveLength(3);
    expect(report.cases.map((one) => one.runResults[0]?.finish)).toEqual([
      "other-worker-item-workflow-finish",
      "other-worker-item-workflow-finish",
      "other-worker-item-workflow-finish",
    ]);
  });

  it("with cases at once each attempt has the hints and the worker of its own: every child runs once", async () => {
    const app = await evalApp();

    const report = await runSuiteOn(app, OtherWorkerEvalSuite, { concurrency: 3 });

    expect(report.cases.every((one) => one.passed === 1)).toBe(true);
    expect(otherLog.ranOn).toHaveLength(3);
  });
});

describe("#884: a nested OtherWorker child", () => {
  it("Parent → OtherWorker C1 → OtherWorker C2 ends: the one virtual instance of an attempt takes every depth without a deadlock", async () => {
    const one = await builtForEvalOf(
      NestedOtherWorkerApplication,
      { processEnv: {} },
      "nested-other-worker-eval-suite",
    );
    built.push(one);

    const report = await runSuiteOn(one, NestedOtherWorkerEvalSuite, {});

    expect(report.cases.every((found) => found.passed === 1)).toBe(true);
    expect(report.cases[0]?.runResults[0]?.finish).toBe("other-worker-item-workflow-finish");
    // only the leaf has an action: it ran once, on the virtual worker's instance — a deadlock would have waited out childClaimTimeout and failed the step
    expect(otherLog.ranOn).toHaveLength(1);
    expect(otherLog.ranOn[0]).not.toBe("");
  }, 30_000);
});

describe("#884: remoteChildSignals per attempt", () => {
  it("what is queued inside an attempt wakes its claimers only, and one outside wakes only the process's", async () => {
    const woken: string[] = [];
    const offProcess = remoteChildSignals.onQueued(() => woken.push("process"));
    try {
      await inOwnChildSignals(async () => {
        const offOwn = remoteChildSignals.onQueued(() => woken.push("attempt"));
        remoteChildSignals.queued();
        offOwn();
        await Promise.resolve();
      });
      remoteChildSignals.queued();

      expect(woken).toEqual(["attempt", "process"]);
    } finally {
      offProcess();
    }
  });

  it("two attempts at once never see each other's hints, however they interleave", async () => {
    const seen: string[] = [];
    const attempt = (name: string, other: string) =>
      inOwnChildSignals(async () => {
        const off = remoteChildSignals.onQueued(() => seen.push(name));
        await new Promise((done) => setTimeout(done, 5));
        remoteChildSignals.queued();
        await new Promise((done) => setTimeout(done, 5));
        off();
        return other;
      });

    await Promise.all([attempt("a", "b"), attempt("b", "a")]);

    expect(seen.sort()).toEqual(["a", "b"]);
  });

  it("a watch on a child's end is woken by that child's end in the same attempt only", async () => {
    const outcomes: boolean[] = [];
    await Promise.all(
      ["x", "y"].map((name) =>
        inOwnChildSignals(async () => {
          const watch = remoteChildSignals.watchEnd("acme/child-1");
          await new Promise((done) => setTimeout(done, 5));
          if (name === "x") remoteChildSignals.ended("acme/child-1");
          await new Promise((done) => setTimeout(done, 5));
          outcomes.push(watch.signal.aborted);
          watch.close();
        }),
      ),
    );

    expect(outcomes.sort()).toEqual([false, true]);
  });
});
