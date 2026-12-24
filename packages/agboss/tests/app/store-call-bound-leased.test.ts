/**
 * #928 AC1 — the leased bound, in memory: a call under a held lease that never answers ends at the
 * lease's loss or at the trust's end (fixed at its start), never by the bound of an unleased call;
 * a call that hangs with its lease ends at the loss.
 */
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { afterEach, beforeEach, describe, expect } from "vitest";
import { ExecutionLeaseLostError, StoreOutcomeSource } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import { processHoldPoints } from "../../src/testing/holds/hold-points.js";
import { reportHeldOperations } from "../../src/testing/faults/held-stores.js";
import { OperationPhase } from "../../src/testing/holds/operation-history.js";
import { StoreHoldPoint } from "../../src/testing/holds/store-points.js";
import { EXECUTION_LEASE, LEASE_SAFETY_MARGIN, RENEW_EVERY } from "../../src/app/lease-fence.js";
import { waitOf } from "../../src/infrastructure/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { passLive } from "../helpers/live-time.js";
import { until } from "../helpers/until.js";
import { kill, resetRecovery } from "../infrastructure/fixtures/recovery.workflow.js";
import { resetFencedEffect } from "./fixtures/fenced-effect.workflow.js";
import { rejectionOf } from "./fixtures/fence-takeover.js";
import {
  SlotWorkflowStart,
  StoreBoundLeasedApplication,
  slots,
} from "./fixtures/store-bound-leased.application.js";
import { causeOf, isGivingBack, settledFlag } from "./fixtures/store-bound-helpers.js";

const one = testWith(StoreBoundLeasedApplication, { storage: "listed" });

const operations: string[] = [];
let stop: () => void = () => undefined;

beforeEach(() => {
  resetFencedEffect();
  resetRecovery();
  resetLogged();
  slots.hung = false;
  slots.asked = 0;
  operations.length = 0;
  stop = reportHeldOperations({
    onOperation: (event) => {
      if (event.phase === OperationPhase.Invoke) operations.push(event.operation);
    },
  });
});

afterEach(() => {
  stop();
  processHoldPoints.releaseAll();
});

/** What a holder trusts of a fresh lease, and a window that holds a whole lease and a renewal. */
const TRUST = EXECUTION_LEASE - LEASE_SAFETY_MARGIN;
const WINDOW = waitOf(EXECUTION_LEASE + RENEW_EVERY);

describe("#928 AC1: the bound of a call under a lease", () => {
  one(
    "AC1: a call whose lease is lost while it hangs rejects at the loss, not at the trust's end",
    async ({ app, clock }) => {
      await app.ready();
      slots.hung = true;
      const call = rejectionOf(execute(app, SlotWorkflowStart, { text: "key-1" }));
      const isSettled = settledFlag(call);
      await until(() => slots.asked === 1, "the slot is asked");
      const startedAt = clock.now().getTime();
      // the store no longer renews this holder: its next renewal says the lease is over
      kill("instance-1");

      await passLive(clock, waitOf(RENEW_EVERY * 2));
      await until(isSettled, "the call ended at the renewal that found the lease lost");

      const error = await call;
      expect(error).toBeInstanceOf(ExecutionLeaseLostError);
      // the lease's own loss, not the bound's hand-over
      expect(causeOf(error)).not.toBeInstanceOf(StoreError.CallTimeout);
      expect(clock.now().getTime() - startedAt).toBeLessThan(TRUST);
      expect(logged.filter((entry) => entry.code === "store.call-timeout")).toEqual([]);
    },
  );

  one(
    "AC1: the bound is fixed at the call's start: a renewal meanwhile does not extend it",
    async ({ app, clock }) => {
      await app.ready();
      slots.hung = true;
      const call = rejectionOf(execute(app, SlotWorkflowStart, { text: "key-2" }));
      const isSettled = settledFlag(call);
      await until(() => slots.asked === 1, "the slot is asked");

      // confirmed renewals move the trust on: the call's bound stays at its start's trust
      await passLive(clock, waitOf(TRUST - seconds(1)));
      expect(isSettled()).toBe(false);
      await passLive(clock, seconds(2));
      await until(isSettled, "the call handed over at its own bound");

      const cause = causeOf(await call);
      expect(cause).toBeInstanceOf(StoreError.CallTimeout);
      if (!(cause instanceof StoreError.CallTimeout)) throw new Error("not a timeout");
      expect(cause.timeout).toBeGreaterThan(TRUST - seconds(1));
      expect(cause.timeout).toBeLessThanOrEqual(TRUST);
    },
  );

  one(
    "AC1: a rate-limit slot held in a step hands over; the log and the counter say it",
    async ({ app, clock }) => {
      await app.ready();
      slots.hung = true;
      const call = rejectionOf(execute(app, SlotWorkflowStart, { text: "key-3" }));
      await until(() => slots.asked === 1, "the slot is asked");

      await passLive(clock, WINDOW);
      const error = await call;

      expect(error).toBeInstanceOf(ExecutionLeaseLostError);
      expect(causeOf(error)).toMatchObject({
        store: "HungSlotRepository",
        operation: "acquire",
        source: StoreOutcomeSource.Framework,
      });
      // abandoned, never released
      expect(operations.filter(isGivingBack)).toEqual([]);
      const timeouts = logged.filter((entry) => entry.code === "store.call-timeout");
      expect(timeouts).toHaveLength(1);
      expect(timeouts[0]).toMatchObject({ level: "warn" });
      expect(timeouts[0]?.message).toContain("HungSlotRepository.acquire");
    },
  );
});
