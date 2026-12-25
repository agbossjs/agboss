/**
 * #1843 — the undo a cancelled execution owes for a payment carried out after all, its instance killed at every point of the
 * way: the other instance ends it, and the payment is refunded once, never twice and never not at all.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  kill,
  levers as instances,
  resetRecovery,
  seen,
} from "../infrastructure/fixtures/recovery.workflow.js";
import { did, resetOrder, sent } from "./fixtures/cancelled-call.workflow.js";
import { inRow, levers, passes, resetOwed } from "./fixtures/owed-undo.workflow.js";

const THREAD = "t-order";
const TENANT = { tenantId: "default" };

/** The instance that holds the tree dies where it stands: it never goes on, and takes no lease again. */
function dies(): Promise<never> {
  kill(seen.leases.at(-1)?.holderInstanceId ?? "nobody");
  return new Promise<never>(() => undefined);
}

/** Dies the first time only: the other instance gets through. */
const once = (): (() => Promise<unknown>) => {
  let isDead = false;
  return () => {
    if (isDead) return Promise.resolve();
    isDead = true;
    return dies();
  };
};

const POINTS = [
  ["while the step runs for its undo", "again", 3],
  ["after the undo was opened, before it refunds", "refunding", 2],
  ["after the refund, before the undo is marked done", "refunded", 2],
] as const;

export function owedUndoCrashCases(store: string, application: Class): void {
  const test = testWith(application, { storage: "listed", instances: 2 });

  beforeEach(() => {
    resetRecovery();
    resetOrder();
    resetOwed();
  });

  const instance = (apps: readonly TestApp[], index: number): TestApp => {
    const found = apps[index];
    if (found === undefined) throw new Error(`the test runs no instance ${String(index)}`);
    return found;
  };
  const inTime = async (clock: VirtualClock, times: number): Promise<void> => {
    for (let step = 0; step < times; step += 1) await clock.advance(seconds(5));
  };

  /** Cancelled on the first instance, over its payment in doubt. */
  async function cancelled(apps: readonly TestApp[], clock: VirtualClock) {
    for (const one of apps) await one.ready();
    const first = instance(apps, 0);
    await execute(first, inRow.start, { text: "order 42" }, { threadId: THREAD });
    expect(await first.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
    await inTime(clock, 2);
  }

  async function settled(app: TestApp, outcome: "executed" | "not-executed") {
    const [call] = (await app.pendingOutboundCallsOf(TENANT)).calls;
    await app.settleOutboundCall({
      ...{ id: String(call?.idempotencyKey), outcome },
      ...(outcome === "executed" ? { result: { id: "ch-1" } } : {}),
      ...{ actor: { id: "ada" }, reason: "looked in the bank's books" },
    });
  }

  const statusOf = async (app: TestApp) => (await app.getStatusHistory(THREAD)).at(-1)?.toStatus;

  describe(`#1843: a crash on the way to the undo of a payment carried out (${store})`, () => {
    for (const [where, place, runs] of POINTS)
      test(`${where}: the other instance refunds, once`, async ({ apps, clock }) => {
        await cancelled(apps, clock);
        levers[place] = once();
        await settled(instance(apps, 1), "executed");
        await inTime(clock, 40);

        expect(instances.dead.size).toBe(1);
        const alive = instance(apps, instances.dead.has("instance-1") ? 1 : 0);
        await vi.waitFor(async () => {
          expect(await statusOf(alive)).toBe("cancelled");
        });
        expect(sent).toEqual(["charge", "refund of ch-1"]);
        expect(passes).toHaveLength(runs);
        expect(did).toEqual(["booked", "unbooked"]);
      });

    for (const [outcome, left] of [
      ["executed", ["charge", "refund of ch-1"]],
      ["not-executed", ["charge"]],
    ] as const)
      test(`between the cancel and the settlement: the cancel is not lost, ${outcome}`, async ({
        apps,
        clock,
      }) => {
        await cancelled(apps, clock);
        kill("instance-1");
        await inTime(clock, 20);
        const second = instance(apps, 1);
        expect((await second.listHeld(TENANT)).items).toMatchObject([
          { reason: "effect-outcome-unknown", onLift: "ends" },
        ]);

        await settled(second, outcome);
        await inTime(clock, 40);

        expect(await statusOf(second)).toBe("cancelled");
        expect(sent).toEqual(left);
        expect(did).toEqual(["booked", "unbooked"]);
      });
  });
}
