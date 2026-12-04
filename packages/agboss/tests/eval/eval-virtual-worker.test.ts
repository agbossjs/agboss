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
import {
  OtherWorkerApplication,
  OtherWorkerRootWorkflowStart,
  otherLog,
} from "../flow/runtime/fixtures/other-worker.workflow.js";

const item = (name: string) => ({ name, delay: 0, outcome: "ok" });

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
