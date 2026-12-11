/**
 * #484 s07 (CI run 48747700027) — a failed `AnyWorker` child is undone in its parent's pass, and
 * that pass may still be waiting for a sibling `AnyWorker` child: its lease is yielded for it. The
 * undo is a step of the tree, so it takes the lease back first — its fence reads a held token —
 * and the tree fails with the child's own failure. Before the fix the undo ran under the yielded
 * lease: its fence read refused (`while its lease is yielded for remote children`) and the tree
 * failed with `ExecutionError.CompensationFailed`, the booking never cancelled.
 */
import { beforeAll, beforeEach, describe, expect } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { readyAll } from "./fixtures/child-end-freeze.js";
import { rejectionOf, settle } from "./fixtures/fence-takeover.js";
import { item } from "./fixtures/finished-work.js";
import { openGate, resetYield, yieldSeen } from "./fixtures/remote-child-yield.workflow.js";
import {
  resetYieldedUndo,
  YieldedUndoApplication,
  yieldedUndoSeen,
  YieldedUndoWorkflowStart,
} from "./fixtures/yielded-undo.workflow.js";

const test = testWith(YieldedUndoApplication, {
  instances: 2,
  concurrency: TestConcurrency.Real,
});

/** The modules an undo loads lazily, loaded first: a first load is real I/O the virtual clock does not wait for. */
beforeAll(async () => {
  await Promise.all([
    import("../../src/flow/runtime/compensation/child-unwind.js"),
    import("../../src/flow/runtime/compensation/held-undo.js"),
    import("../../src/flow/runtime/compensation/join-unwind.js"),
    import("../../src/flow/runtime/compensation/unwinding-marks.js"),
    import("../../src/flow/runtime/compensation/visit-entries.js"),
    import("../../src/app/compensation/root-unwind.js"),
  ]);
});

beforeEach(() => {
  resetYield();
  resetYieldedUndo();
  resetLogged();
});

describe("#484 s07: a failed AnyWorker child's undo while its sibling still runs elsewhere", () => {
  test("runs under the reclaimed lease: its fence reads a held token, the tree fails with the child's failure", async ({
    apps,
    clock,
  }) => {
    const [a] = apps;
    if (a === undefined) throw new Error("two instances");
    await readyAll(apps);
    const settled = { isSettled: false };
    const call = rejectionOf(
      execute(a, YieldedUndoWorkflowStart, [item("gate"), item("fast", "fail")], {
        threadId: "thread-yielded-undo",
      }),
    ).finally(() => {
      settled.isSettled = true;
    });
    await until(() => yieldSeen.runs.length === 2, "both children at their gated step");
    for (let step = 0; step < 24 && !settled.isSettled; step += 1) {
      await clock.advance(seconds(10));
      await settle();
    }
    openGate();
    const error = await call;
    await settle();

    expect(yieldSeen.runs.map((run) => run.name).sort()).toEqual(["fast", "gate"]);
    expect(error).not.toBeInstanceOf(ExecutionError.CompensationFailed);
    expect(yieldedUndoSeen.cancels).toHaveLength(2);
    for (const cancel of yieldedUndoSeen.cancels) expect(cancel).toMatch(/^booking-\w+@[1-9]\d*$/);
  });
});
