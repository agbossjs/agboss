/**
 * #1341 — another instance takes the lease while a cancel waits for a cleanup: the wait ends at once,
 * and the old holder writes and undoes nothing more.
 */
import { beforeEach, describe, expect } from "vitest";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { UndoDesk } from "../flow/runtime/fixtures/undo.workflow.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  resetWait,
  WaitLongApplication,
  waitSeen,
  WaitStart,
} from "./fixtures/interrupt-wait.workflow.js";

const test = testWith(WaitLongApplication, { instances: 2, concurrency: TestConcurrency.Real });
const THREAD = "t-wait-taken";

beforeEach(() => {
  resetWait();
});

async function liveFor(clock: VirtualClock, steps: number): Promise<void> {
  for (let step = 0; step < steps; step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
}

describe("#1341: a lease lost while a cancel waits for a cleanup", () => {
  test("the old holder's wait ends at once, and it writes and undoes nothing", async ({
    apps,
    clock,
    leases,
    mockService,
  }) => {
    const desk = mockService(UndoDesk);
    desk.reserve.mockResolvedValue("seat-1");
    desk.release.mockImplementation(() => {
      waitSeen.log.push("undo");
      return Promise.resolve();
    });
    const old = instance(apps, 0);
    const other = instance(apps, 1);
    await old.ready();
    let isSettled = false;
    const run = execute(old, WaitStart, { guest: "ada" }, { threadId: THREAD })
      .catch((error: unknown) => error)
      .finally(() => {
        isSettled = true;
      });
    await until(() => waitSeen.log.includes("step:begun"), "the step");
    await other.ready();
    // of a running execution the call answers at once: the run is what waits
    await old.cancel(THREAD);
    await until(() => waitSeen.log.some((line) => line.startsWith("cleanup:begun")), "the cleanup");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(isSettled).toBe(false);
    leases.freeze(old);
    await liveFor(clock, 12);
    const taken = await other.getStatusHistory(THREAD);
    const undone = waitSeen.log.filter((line) => line === "undo").length;
    leases.thaw(old);
    await liveFor(clock, 3);
    await until(() => isSettled, "the old holder's run");
    await settle();

    expect(undone).toBe(1);
    expect(waitSeen.log.filter((line) => line === "undo")).toHaveLength(1);
    expect(waitSeen.log).not.toContain("cleanup:done");
    expect(await other.getStatusHistory(THREAD)).toEqual(taken);
    waitSeen.let();
    await run;
  });
});
