/**
 * #1694 — the window a holder's fence check cannot close: a failed root's undo starts with its token
 * under no fence (the pass's `isFenced` reads none), its refund takes effect, and only then an
 * `Immediate` pause lands, on another instance. The holder, frozen before its done mark, loses the
 * tree and its lease with it, so it never writes the done mark. `app.unpause` takes the tree on a lease above
 * the fence and finishes the undo — the refund runs again under the same key, so it is a replay: the
 * booking is refunded once, the root ends once, failed, never by the frozen holder.
 */
import { beforeAll, beforeEach, describe, expect } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { execute } from "../helpers/flow.js";
import { resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { rejectionOf, settle } from "./fixtures/fence-takeover.js";
import { item } from "./fixtures/finished-work.js";
import { readyAll } from "./fixtures/child-end-freeze.js";
import { openGate, resetYield } from "./fixtures/remote-child-yield.workflow.js";
import { atUndo, resetUndoOnce, undoOnceSeen, UndoPoint } from "./fixtures/undo-once.actions.js";
import { OnceRootWorkflowStart, UndoOnceApplication } from "./fixtures/undo-once.workflow.js";

const test = testWith(UndoOnceApplication, { storage: "listed", instances: 2 });
const THREAD = "thread-o";

beforeAll(async () => {
  await Promise.all([
    import("../../src/app/unwinding-takeover.js"),
    import("../../src/app/cancel-requests.js"),
    import("../../src/app/cancel-thread.js"),
    import("../../src/app/unpause-move.js"),
    import("../../src/app/compensation/root-unwind.js"),
    import("../../src/flow/runtime/compensation/unwinding-marks.js"),
  ]);
});

beforeEach(() => {
  resetYield();
  resetUndoOnce();
  resetLogged();
});

/** Advances live time in steps of 10 s until `done`, at most `steps` times. */
async function liveUntil(clock: VirtualClock, done: () => boolean, steps: number): Promise<void> {
  for (let step = 0; step < steps && !done(); step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
}

describe("#1694: an Immediate pause that lands during an undo, after its effect", () => {
  test("#1694 the undo is finished on a lease above the fence under the same key: one refund, the root failed once", async ({
    apps,
    clock,
    leases,
  }) => {
    const [a, b] = apps;
    if (a === undefined || b === undefined) throw new Error("two instances");
    const byId = await readyAll(apps);
    const frozen: string[] = [];
    let thaw = (): void => undefined;
    const thawed = new Promise<void>((resolve) => {
      thaw = resolve;
    });
    atUndo(UndoPoint.ActionAfter, 1, async (instanceId) => {
      frozen.push(instanceId);
      const app = byId.get(instanceId);
      if (app !== undefined) leases.freeze(app);
      await thawed;
    });
    openGate();
    const call = rejectionOf(
      execute(a, OnceRootWorkflowStart, item("root", "fail"), { threadId: THREAD }),
    );
    await until(() => frozen.length > 0, "the undo's holder frozen after its refund");
    expect(undoOnceSeen.refunds).toHaveLength(1);

    // the pause lands now: the holder's token is fenced after its refund took effect
    await b.pause(THREAD, { mode: InterruptMode.Immediate });
    const unpaused = rejectionOf(b.unpause(THREAD));
    let isUnpaused = false;
    void unpaused.then(() => {
      isUnpaused = true;
    });
    await liveUntil(clock, () => isUnpaused || undoOnceSeen.roots.length > 0, 24);
    await until(() => undoOnceSeen.roots.length > 0, "the tree ended where it was unpaused");
    thaw();
    for (const app of apps) leases.thaw(app);
    await call;
    await unpaused;
    await liveUntil(clock, () => false, 3);
    await settle();

    expect(undoOnceSeen.bookings).toHaveLength(1);
    expect(undoOnceSeen.refunds.map((refund) => refund.bookingId)).toEqual(undoOnceSeen.bookings);
    // the undo action ran again on the new lease: its refund a replay of the same key
    expect(undoOnceSeen.undos).toHaveLength(2);
    expect(new Set(undoOnceSeen.undos.map((undo) => undo.key)).size).toBe(1);
    expect(undoOnceSeen.roots).toHaveLength(1);
    expect(undoOnceSeen.roots[0]?.error).toBe("StepError.Action");
    expect(frozen).not.toContain(undoOnceSeen.roots[0]?.instanceId);
  });
});
