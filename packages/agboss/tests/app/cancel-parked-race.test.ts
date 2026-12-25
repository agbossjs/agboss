/**
 * A parked tree that a sweep and an operator's call end at the same time (#1152): the undo runs once, also when the sweep's
 * cleanup dies half way; the call is told that its request ended the tree; a request nobody can read ends nothing.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import {
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  FileRepository,
} from "../../src/index.js";
import { InterruptMode, StopRequestState } from "../../src/app/interrupt-types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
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

const one = testWith(CancelFenceApplication);
const two = testWith(CancelFenceApplication, { instances: 2 });
const THREAD = "t-parked";

beforeEach(() => {
  resetFencedEffect();
  resetSeen();
  resetParkingHold();
  behaviour.isSwallowing = false;
  behaviour.failWith = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  letAllGo();
});

async function parkedTree(app: TestApp) {
  gates.before = 1;
  const call = execute(app, FenceChargeStart, { text: "order-1" }, { threadId: THREAD });
  call.catch(() => undefined);
  await frozenRuns(1);
  await app.pause(THREAD, { mode: InterruptMode.Immediate });
  letAllGo();
  const parked = await call;
  expect(parked).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });
  return { tenantId: "default", rootExecutionId: parked.executionId };
}
const statusOf = async (app: TestApp) =>
  (await app.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 1))[0]?.status;

type Method = (...args: unknown[]) => Promise<unknown>;
/** The object that declares `name` on the prototype chain of `target`: every instance's calls go through it. */
function ownerOf<Name extends string>(target: object, name: Name): Record<Name, Method> {
  let at: object | null = target;
  while (at !== null && !Object.hasOwn(at, name)) at = Object.getPrototypeOf(at) as object | null;
  if (at === null) throw new Error(`no ${name}`);
  return at as Record<Name, Method>;
}
/** The sweeps are due one second from now. */
async function almostDue(clock: VirtualClock) {
  await clock.advance(seconds(29));
  await settle();
}
/** The sweeps look, and end what they find. */
async function sweepsLook(clock: VirtualClock) {
  await clock.advance(seconds(2));
  for (let turn = 0; turn < 6; turn += 1) await settle();
}
/** Every run of the undo, whether or not its idempotency key replayed it: an undo without one pays back at each. */
const undone = () => seen.fenced.filter(({ name }) => name === "release");

describe("#1152: a parked tree ended by a sweep beside an operator's call", () => {
  two(
    "a sweep ends the tree while app.cancel waits for its lease, its cleanup fails once: the undo runs once",
    async ({ apps, clock }) => {
      const [a, b] = apps as readonly [TestApp, TestApp];
      await a.ready();
      await b.ready();
      await parkedTree(a);
      await almostDue(clock);
      vi.spyOn(
        ownerOf(a.resolve(FileRepository), "markOwnerCompleted"),
        "markOwnerCompleted",
      ).mockRejectedValueOnce(new Error("connection reset"));
      const leases = ownerOf(b.resolve(ExecutionLeaseRepository), "acquire");
      const acquire = leases.acquire;
      let isArmed = true;
      let atSweep: unknown;
      vi.spyOn(leases, "acquire").mockImplementation(async function (
        this: unknown,
        ...args: unknown[]
      ) {
        if (isArmed) {
          isArmed = false; // app.cancel's own take: it read the record `paused` and is slow here
          await sweepsLook(clock);
          atSweep = { status: await statusOf(a), undone: undone().length };
        }
        return acquire.apply(this, args);
      });
      const answer = await b.cancel(THREAD);
      expect(atSweep).toEqual({ status: "cancelled", undone: 1 });
      expect(undone()).toHaveLength(1);
      expect(answer).toEqual({ cancelled: true, isUndoPending: false });
    },
  );

  two(
    "a sweep ends the tree on the request of app.cancel: the cancel answers that it cancelled",
    async ({ apps, clock }) => {
      const [a, b] = apps as readonly [TestApp, TestApp];
      await a.ready();
      await b.ready();
      await parkedTree(a);
      await almostDue(clock);
      const leases = ownerOf(b.resolve(ExecutionLeaseRepository), "requestCancel");
      const requestCancel = leases.requestCancel;
      let isArmed = true;
      vi.spyOn(leases, "requestCancel").mockImplementation(async function (
        this: unknown,
        ...args: unknown[]
      ) {
        const marked = await requestCancel.apply(this, args);
        if (isArmed) {
          isArmed = false;
          await sweepsLook(clock);
        }
        return marked;
      });
      const answer = await b.cancel(THREAD);
      expect(await statusOf(a)).toBe("cancelled");
      expect(answer).toEqual({ cancelled: true, isUndoPending: false });
    },
  );

  two(
    "a sweep ends the tree on the request of app.stop: the stop answers that it stopped",
    async ({ apps, clock }) => {
      const [a, b] = apps as readonly [TestApp, TestApp];
      await a.ready();
      await b.ready();
      await parkedTree(a);
      await almostDue(clock);
      const leases = ownerOf(b.resolve(ExecutionLeaseRepository), "requestStop");
      const requestStop = leases.requestStop;
      vi.spyOn(leases, "requestStop").mockImplementationOnce(async function (
        this: unknown,
        ...args: unknown[]
      ) {
        const marked = await requestStop.apply(this, args);
        await sweepsLook(clock);
        return marked;
      });
      expect((await b.stop(THREAD)).state).toBe(StopRequestState.Stopped);
      expect(await statusOf(a)).toBe("stopped");
      expect(undone()).toEqual([]);
    },
  );

  one(
    "a stop that died after its mark, one read of the mark fails under the lease: nothing is undone",
    async ({ app, clock }) => {
      const tree = await parkedTree(app);
      await app.resolve(ExecutionLeaseRepository).requestStop(tree, InterruptMode.AfterStep);
      const leases = ownerOf(app.resolve(ExecutionLeaseRepository), "markedOf");
      const markedOf = leases.markedOf;
      let reads = 0;
      vi.spyOn(leases, "markedOf").mockImplementation(function (this: unknown, ...args: unknown[]) {
        reads += 1;
        // the look's read is answered, the one that asks what kind of end it is fails
        return reads === 2
          ? Promise.reject(new Error("connection reset"))
          : markedOf.apply(this, args);
      });
      for (let sweep = 0; sweep < 3; sweep += 1) {
        await clock.advance(seconds(30));
        await settle();
      }
      expect(seen.released).toEqual([]);
      expect(await statusOf(app)).toBe("stopped");
    },
  );

  one(
    "a stop that lands before the finish is written, its mark unreadable then: nothing is undone, a later look ends it stopped",
    async ({ app, clock }) => {
      await app.ready();
      const records = app.resolve(ExecutionRecordRepository);
      const leases = app.resolve(ExecutionLeaseRepository);
      const write = records.completeUnlessInterrupted.bind(records);
      vi.spyOn(records, "completeUnlessInterrupted").mockImplementationOnce(async (...args) => {
        const [running] = await records.lastTurns("default", THREAD, 1);
        await leases.requestStop(
          { tenantId: "default", rootExecutionId: running?.runId ?? "" },
          InterruptMode.AfterStep,
        );
        vi.spyOn(leases, "markedOf").mockRejectedValueOnce(new Error("connection reset"));
        return write(...args);
      });

      const ended = await execute(
        app,
        FenceChargeStart,
        { text: "order-1" },
        { threadId: THREAD },
      ).catch((error: unknown) => error);

      expect(ended).toMatchObject({ code: "execution.lease-lost" });
      expect(undone()).toEqual([]);
      for (let sweep = 0; sweep < 3; sweep += 1) {
        await clock.advance(seconds(30));
        await settle();
      }
      expect(await statusOf(app)).toBe("stopped");
      expect(undone()).toEqual([]);
    },
  );
});
