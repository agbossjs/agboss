/**
 * #1609: a store that fails once while an expiry's reassignment is planned costs the escalation nothing: the look that
 * met it records nothing, and the next one plans it again. It was taken for a reassignment that cannot be made, so the
 * pause was closed as `fail()` for good.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";

const store = vi.hoisted(() => ({ isArmed: false, failed: 0 }));
vi.mock("../../src/app/pause-frame.js", async (load) => {
  const real = await load<typeof import("../../src/app/pause-frame.js")>();
  return {
    ...real,
    treeStateOf: (...args: Parameters<typeof real.treeStateOf>) => {
      if (!store.isArmed) return real.treeStateOf(...args);
      store.isArmed = false;
      store.failed += 1;
      return Promise.reject(new Error("the checkpoint store is away"));
    },
  };
});

import { PauseExpiration } from "../../src/channels/pause-expiration.js";
import { PauseExpiryBound, PauseStatus } from "../../src/infrastructure/pause-record.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith } from "../../src/testing/index.js";
import { hours, seconds } from "../../src/units/index.js";
import {
  expiry,
  ExpiryApplication,
  ExpiryWorkflowStart,
  resetExpiry,
} from "../flow/fixtures/expiry.fixture.js";
import { execute } from "../helpers/flow.js";

const test = testWith(ExpiryApplication, { storage: "listed" });

beforeEach(resetExpiry);
afterEach(() => {
  store.isArmed = false;
  store.failed = 0;
});

describe("#1609: an expiry that reassigns past the run's deadline", () => {
  test.for([
    ["every read answers", 0],
    ["the read of its checkpoint fails once", 1],
  ] as const)("is reassigned when %s", async ([, failures], { app, clock }) => {
    expiry.behavior = () => {
      store.isArmed = store.failed < failures;
      return PauseExpiration.reassign({ assignees: ["deputy"], timeout: hours(10) });
    };
    const paused = await execute(
      app,
      ExpiryWorkflowStart,
      { orderId: "o" },
      {
        deadline: hours(30),
      },
    );

    await clock.advance(hours(24));
    await clock.advance(SWEEP_EVERY);
    await clock.advance(seconds(20));
    await clock.advance(SWEEP_EVERY);

    const pauses = await app
      .resolve(PausedExecutionRepository)
      .findAllByTenantIdAndRootExecutionId("default", paused.executionId);
    expect(store.failed).toBe(failures);
    expect(pauses).toMatchObject([
      {
        status: PauseStatus.Pending,
        assignees: ["deputy"],
        expiryBound: PauseExpiryBound.RunDeadline,
      },
    ]);
    expect(expiry.directorAsked).toEqual([]);
  });
});
