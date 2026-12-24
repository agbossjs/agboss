/**
 * A claimed child that only waits for its own children works no step and keeps no place from them: a chain of `AnyWorker` children longer
 * than the instance's step slots ends, where each waiting child was counted as one that takes a slot again and the last was never claimed.
 */
import { describe, expect } from "vitest";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { untilSettled } from "../metrics/support/runs.js";
import {
  WaitingSlotsApplication,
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
});
