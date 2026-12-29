/**
 * #1843 — a lift touches only the hold it was asked for: between the read of a hold and its lift another instance may lift
 * the tree and hold it again for another reason. That second hold stands, with no lift begun on it.
 */
import { describe, expect, it } from "vitest";
import { heldEffectsOf } from "../../src/app/held-effects.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { onLiftOf } from "../../src/app/on-lift.js";
import { liftedOnceSettled } from "../../src/app/hold-of-calls.js";
import { liftHeldIn } from "../../src/app/hold-changes.js";
import type { HoldSurface } from "../../src/app/hold-commands.js";
import { HeldChangeOutcome } from "../../src/app/hold-types.js";
import {
  keepUnknownEffects,
  type UnknownEffect,
} from "../../src/flow/runtime/compensation/unknown-effects.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";
import { storeClockOf } from "../helpers/store-clock.js";

const TREE = { tenantId: "default", rootExecutionId: "run-1" };
const CALL = { name: "pay", callId: "call-1" };

/** A tree held for one effect: a call, which ended as `status` says, or an action. */
async function heldForCall(status: OutboundCallStatus, effect: UnknownEffect = CALL) {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const leases = new InMemoryExecutionLeaseRepository(
    storeClockOf(clock),
    applicationOn(":memory:"),
    database,
  );
  const trees = new InMemoryExecutionTreeRepository(database);
  const surface: HoldSurface = {
    leases,
    trees,
    clock,
    pauses: new InMemoryPausedExecutionRepository(),
    calls: {
      findByTenantIdAndIdempotencyKey: () => Promise.resolve({ status } as never),
    },
    records: {
      findByTenantIdAndRunId: () => Promise.resolve({ threadId: "thread-1" } as never),
      findOpenRootsByThread: () => Promise.resolve([]),
    },
  };
  await keepUnknownEffects({ trees, tree: TREE }, "run-1", [effect]);
  await leases.raiseFrameworkHold(TREE, { reason: HoldReason.EffectOutcomeUnknown });
  return { surface, leases };
}

describe("#1843: the lift of a tree held for calls", () => {
  it("lifts it once each call ended, and only then", async () => {
    const pending = await heldForCall(OutboundCallStatus.Pending);
    expect(await liftedOnceSettled(pending.surface, TREE, {})).toBe(false);
    expect((await pending.leases.pauseOf(TREE)).hold?.liftAt).toBeNull();

    const ended = await heldForCall(OutboundCallStatus.Completed);
    expect(await liftedOnceSettled(ended.surface, TREE, {})).toBe(true);
    expect((await ended.leases.pauseOf(TREE)).hold).toBeUndefined();
  });

  for (const [what, find] of [
    ["no row is found for", () => Promise.resolve(undefined)],
    [
      "the row is damaged of",
      () => Promise.reject(new StoreError.UnreadableRecord({ record: "outbound call record" })),
    ],
  ] as const)
    it(`a call ${what} is unknown still: the tree stays held and names it`, async () => {
      const { surface, leases } = await heldForCall(OutboundCallStatus.Pending);
      const at: HoldSurface = { ...surface, calls: { findByTenantIdAndIdempotencyKey: find } };

      expect(await liftedOnceSettled(at, TREE, {})).toBe(false);

      const { hold } = await leases.pauseOf(TREE);
      if (hold === undefined) throw new Error("the tree is held no more");
      expect(await heldEffectsOf(at, { ...TREE, hold })).toMatchObject([CALL]);
    });

  it("a store that cannot be asked now says so: neither ended nor unknown", async () => {
    const { surface } = await heldForCall(OutboundCallStatus.Pending);
    const down = new Error("the database is locked");
    const at: HoldSurface = {
      ...surface,
      calls: { findByTenantIdAndIdempotencyKey: () => Promise.reject(down) },
    };

    await expect(liftedOnceSettled(at, TREE, {})).rejects.toBe(down);
  });

  it("an action of unknown outcome is a person's to look at: never lifted by itself", async () => {
    const { surface } = await heldForCall(OutboundCallStatus.Completed, { name: "book" });

    expect(await liftedOnceSettled(surface, TREE, {})).toBe(false);
  });

  it("a lift goes on with the execution, or ends one whose cancel was accepted and whose undo has not begun", async () => {
    const { surface } = await heldForCall(OutboundCallStatus.Pending);
    expect(await onLiftOf(surface, TREE)).toBe("continues");

    await surface.trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, {});

    expect(await onLiftOf(surface, TREE)).toBe("ends");
  });

  for (const [what, lift] of [
    ["the lift after a settlement", (at: HoldSurface) => liftedOnceSettled(at, TREE, {})],
    [
      "app.liftHold",
      async (at: HoldSurface) =>
        (await liftHeldIn(at, { executionId: "run-1" })).items[0]?.outcome ===
        HeldChangeOutcome.Lifted,
    ],
  ] as const)
    it(`${what}: a tree lifted and held again for another reason in between stays held, no lift begun`, async () => {
      const { surface, leases } = await heldForCall(OutboundCallStatus.Completed);
      const racing: HoldSurface = {
        ...surface,
        leases: Object.assign(Object.create(leases) as typeof leases, {
          latchHoldLift: async (...asked: Parameters<typeof leases.latchHoldLift>) => {
            await leases.clearFrameworkHold(TREE);
            await leases.raiseFrameworkHold(TREE, { reason: HoldReason.NoCompatibleBuild });
            return leases.latchHoldLift(...asked);
          },
        }),
      };

      expect(await lift(racing)).toBe(false);

      expect((await leases.pauseOf(TREE)).hold).toMatchObject({
        reason: HoldReason.NoCompatibleBuild,
        holdEpoch: 2,
        liftAt: null,
      });
    });
});
