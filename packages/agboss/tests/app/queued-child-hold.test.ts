/**
 * #1763 — a `ChildPlacement.AnyWorker` child whose step meets a sealed value no key opens: its worker holds the whole
 * tree and leaves the child's row `Running`. The row never ends `Failed`, so the parent neither fails nor takes a side
 * path; once the hold is lifted a worker runs the step again and the tree finishes.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { ExecutionRecordRepository, ExecutionStatus } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  GatedItemAction,
  openGate,
  RemoteChildYieldApplication,
  resetYield,
  YieldOneWorkflowStart,
  yieldSeen,
} from "./fixtures/remote-child-yield.workflow.js";

const test = testWith(RemoteChildYieldApplication, { instances: 2 });
const THREAD = "t-1763-queued-child";

beforeEach(resetYield);
afterEach(() => {
  openGate();
  vi.restoreAllMocks();
});

async function liveFor(clock: VirtualClock, steps: number): Promise<void> {
  for (let step = 0; step < steps; step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
}

describe("#1763: a queued child that meets a value no key opens", () => {
  test("its tree is held, and finishes once the key is back and the hold lifted", async ({
    apps,
    clock,
  }) => {
    const [first, second] = apps;
    if (first === undefined || second === undefined) throw new Error("the test runs two instances");
    await second.ready();
    await first.ready();
    const key = { isLost: true };
    vi.spyOn(GatedItemAction.prototype, "execute").mockImplementation(({ item }) =>
      key.isLost
        ? Promise.reject(new CheckpointUnsealError({ reason: UnsealReason.KeyLost }))
        : Promise.resolve({ name: item.name }),
    );
    const call = execute(
      first,
      YieldOneWorkflowStart,
      { name: "item-1763", delay: 0, outcome: "ok" },
      { threadId: THREAD },
    );
    await liveFor(clock, 3);

    const held = await call;
    expect(held).toMatchObject({
      status: ExecutionStatus.Paused,
      isHeld: true,
      holdReason: "checkpoint-unreadable",
    });

    key.isLost = false;
    await first.liftHold({ threadId: THREAD });
    await liveFor(clock, 12);

    const [record] = await first.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 1);
    expect(record?.status).toBe("answered");
    expect(yieldSeen.ends).toHaveLength(2);
  });
});
