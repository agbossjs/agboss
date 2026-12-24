/**
 * A claimed child that only waits for its own children works no step and keeps no place from them: a chain of `AnyWorker` children longer
 * than the instance's step slots ends, where each waiting child was counted as one that takes a slot again and the last was never claimed.
 */
import { afterEach, describe, expect, vi } from "vitest";
import { ChildExecutionQueueRepository } from "../../src/index.js";
import { seconds } from "../../src/units/index.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { settle } from "./fixtures/fence-takeover.js";
import { untilSettled, watched } from "../metrics/support/runs.js";
import {
  waitingSlots,
  WaitingSlotsApplication,
  WaitingSlotsBatchesStart,
  WaitingSlotsParentsStart,
  WaitingSlotsRootStart,
} from "./fixtures/waiting-slots.workflow.js";

const item = (name: string) => ({ name, delay: 0, outcome: "ok" });

const test = testWith(WaitingSlotsApplication, { concurrency: TestConcurrency.Real });

afterEach(() => {
  waitingSlots.gate = undefined;
});

describe("a child that waits for its children leaves them the instance's step slots", () => {
  test("a chain of three children on any instance ends on one instance of two slots", async ({
    app,
    clock,
  }) => {
    await app.ready();

    const call = execute(app, WaitingSlotsRootStart, { name: "a", delay: 0, outcome: "ok" });

    await untilSettled(call, clock);

    expect((await call).status).toBe("finished");
  });

  test("an instance keeps no more waiting children of one depth than it has slots, and leaves the rest queued", async ({
    app,
    clock,
  }) => {
    await app.ready();

    // the child of each parent runs on another worker, and there is none
    const calls = ["a", "b", "c", "d", "e"].map((name) =>
      execute(app, WaitingSlotsParentsStart, item(name)),
    );
    for (const call of calls) call.catch(() => undefined);
    const queue = app.resolve(ChildExecutionQueueRepository);
    await vi.waitFor(async () => {
      expect(await queue.countByStatus()).toMatchObject({ running: 2, queued: 5 });
    });
    await passLive(clock, seconds(93));

    // two parents wait here, each with its child queued; the other three are for other instances
    await vi.waitFor(async () => {
      expect(await queue.countByStatus()).toMatchObject({ running: 2, queued: 5 });
    });
    // nobody comes for the children: each pair of parents fails at the claim timeout, and the next is claimed; none waits for ever
    const all = Promise.allSettled(calls);
    const progress = watched(all);
    for (let look = 0; look < 200 && !progress.isSettled(); look += 1) {
      await passLive(clock, seconds(7));
      await settle();
    }
    expect(progress.isSettled()).toBe(true);
    expect((await all).map((call) => call.status)).toEqual(calls.map(() => "rejected"));
  });

  test("one instance alone, full at one depth with more of it and of the depth above in the queue, finishes every tree", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const gate = new AbortController();
    waitingSlots.gate = new Promise((open) => {
      gate.signal.addEventListener("abort", () => {
        open();
      });
    });
    const items = ["a", "b", "c"].map(item);
    const calls = [1, 2, 3].map(() => execute(app, WaitingSlotsBatchesStart, items));
    const queue = app.resolve(ChildExecutionQueueRepository);

    // two batches wait and one is queued; of their six children two wait and four are queued; two of the last depth work
    await vi.waitFor(async () => {
      expect(await queue.countByStatus()).toMatchObject({ running: 6, queued: 5 });
    });
    gate.abort();
    const all = Promise.all(calls);
    await untilSettled(all, clock);

    expect((await all).map((out) => out.status)).toEqual(["finished", "finished", "finished"]);
  });
});
