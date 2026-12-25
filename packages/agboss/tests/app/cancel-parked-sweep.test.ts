/**
 * A cancel or a stop of a tree parked by `app.pause` that wrote its durable request and did not end the tree (#1152, #1341): the
 * instance died after the mark, or it is an `Ingress`, which only asks (#1614). A parked tree has no open pause, so the look at
 * the open pauses never finds it: the look at the `paused` records ends it, on any instance that sweeps — a cancel with its
 * undo run once, a stop with nothing undone —, and does not wake it.
 */
import { afterEach, beforeEach, describe, expect } from "vitest";
import {
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  ExecutionTreeRepository,
} from "../../src/index.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  frozenRuns,
  gates,
  letAllGo,
  resetFencedEffect,
} from "./fixtures/fenced-effect.workflow.js";
import {
  behaviour,
  CancelFenceApplication,
  FenceChargeStart,
  resetParkingHold,
  resetSeen,
  seen,
} from "./fixtures/cancel-fence.workflow.js";

const test = testWith(CancelFenceApplication);
const roles = testWith(CancelFenceApplication, {
  instances: [{ role: ExecutionRole.All }, { role: ExecutionRole.Ingress }],
});
const THREAD = "t-parked";

beforeEach(() => {
  resetFencedEffect();
  resetSeen();
  resetParkingHold();
  behaviour.isSwallowing = false;
  behaviour.failWith = undefined;
});
afterEach(letAllGo);

/** A tree that reserved, was paused by an operator before its charge and rests: `paused`, no pause of its own open. */
async function parkedTree(app: TestApp) {
  gates.before = 1;
  const call = execute(app, FenceChargeStart, { text: "order-1" }, { threadId: THREAD });
  call.catch(() => undefined);
  await frozenRuns(1);
  await app.pause(THREAD, { mode: InterruptMode.Immediate });
  letAllGo();
  const parked = await call;
  expect(parked).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });
  expect(seen.reserved).toEqual(["order-1"]);
  return { tenantId: "default", rootExecutionId: parked.executionId };
}

const statusOf = async (app: TestApp): Promise<string | undefined> =>
  (await app.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 1))[0]?.status;

async function swept(clock: VirtualClock): Promise<void> {
  for (let sweep = 0; sweep < 4; sweep += 1) {
    await clock.advance(SWEEP_EVERY);
    await settle();
  }
}

describe("a parked tree whose cancel or stop only left its request", () => {
  test("left alone while nobody asked: the sweeps neither end nor wake it", async ({
    app,
    clock,
  }) => {
    await parkedTree(app);

    await swept(clock);

    expect(await statusOf(app)).toBe("paused");
    expect(seen.released).toEqual([]);
    expect(seen.charged).toEqual([]);
  });

  test.for([{ hasKey: false }, { hasKey: true }])(
    "a cancel that died after its mark (its tree key written: $hasKey): ended cancelled, its undo run once",
    async ({ hasKey }, { app, clock }) => {
      const tree = await parkedTree(app);
      await app.resolve(ExecutionLeaseRepository).requestCancel(tree);
      if (hasKey)
        await app.resolve(ExecutionTreeRepository).saveIfAbsentInTree(tree, CANCEL_REQUEST_KEY, {
          requestedAt: clock.now().toISOString(),
          ownerId: null,
        });

      await swept(clock);

      expect(await statusOf(app)).toBe("cancelled");
      expect(seen.released).toEqual(["reservation-order-1"]);
      expect(seen.charged).toEqual([]);
      expect(await app.cancel(THREAD)).toEqual({ cancelled: false, isUndoPending: false });
    },
  );

  test("a stop that died after its mark: ended stopped, nothing undone", async ({ app, clock }) => {
    const tree = await parkedTree(app);
    await app.resolve(ExecutionLeaseRepository).requestStop(tree, InterruptMode.AfterStep);

    await swept(clock);

    expect(await statusOf(app)).toBe("stopped");
    expect(seen.released).toEqual([]);
    expect(seen.charged).toEqual([]);
  });

  roles(
    "app.cancel on an Ingress, which ends no tree itself: the sweep of an instance that does ends it, its undo run once",
    async ({ apps, clock }) => {
      const [worker, ingress] = apps;
      if (worker === undefined || ingress === undefined)
        throw new Error("the test runs two instances");
      await worker.ready();
      await ingress.ready();
      await parkedTree(worker);

      expect(await ingress.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
      expect(await statusOf(worker)).toBe("paused");
      await swept(clock);

      expect(await statusOf(worker)).toBe("cancelled");
      expect(seen.released).toEqual(["reservation-order-1"]);
      expect(seen.charged).toEqual([]);
    },
  );

  roles(
    "app.stop on an Ingress: the sweep of an instance that ends trees ends it stopped, nothing undone",
    async ({ apps, clock }) => {
      const [worker, ingress] = apps;
      if (worker === undefined || ingress === undefined)
        throw new Error("the test runs two instances");
      await worker.ready();
      await ingress.ready();
      await parkedTree(worker);

      await ingress.stop(THREAD);
      expect(await statusOf(worker)).toBe("paused");
      await swept(clock);

      expect(await statusOf(worker)).toBe("stopped");
      expect(seen.released).toEqual([]);
      expect(seen.charged).toEqual([]);
    },
  );
});
