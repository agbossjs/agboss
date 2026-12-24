/**
 * A claimed child that only waits for its own children works no step and keeps no place from them: a chain of `AnyWorker` children longer
 * than the instance's step slots ends, where each waiting child was counted as one that takes a slot again and the last was never claimed.
 */
import { describe, expect, vi } from "vitest";
import { ChildExecutionQueueRepository } from "../../src/index.js";
import { seconds } from "../../src/units/index.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { untilSettled } from "../metrics/support/runs.js";
import {
  WaitingSlotsApplication,
  WaitingSlotsParentsStart,
  WaitingSlotsRootStart,
} from "./fixtures/waiting-slots.workflow.js";

const test = testWith(WaitingSlotsApplication, { concurrency: TestConcurrency.Real });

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
    const stop = new AbortController();
    const item = (name: string) => ({ name, delay: 0, outcome: "ok" });

    // the child of each parent runs on another worker, and there is none
    const calls = ["a", "b", "c", "d", "e"].map((name) =>
      execute(app, WaitingSlotsParentsStart, item(name), { signal: stop.signal }),
    );
    for (const call of calls) call.catch(() => undefined);
    const queue = app.resolve(ChildExecutionQueueRepository);
    await vi.waitFor(async () => {
      expect(await queue.countByStatus()).toMatchObject({ running: 2, queued: 5 });
    });
    for (let look = 0; look < 3; look += 1) await clock.advance(seconds(31));

    // two parents wait here, each with its child queued; the other three are for other instances
    await vi.waitFor(async () => {
      expect(await queue.countByStatus()).toMatchObject({ running: 2, queued: 5 });
    });
    stop.abort();
    await Promise.allSettled(calls);
  });
});
