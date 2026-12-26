/**
 * #533 item 3 — the in-memory lease and outbound-call stores at their edges, read in their rows:
 * a yield marks the held row yielded (and a yield of a lease not held marks nothing); a take of a
 * key with no stored lease names no previous holder; an outbound call's write raises the scope's
 * mark like a fenced effect's; an attempt ends once; an intent that ended exactly at the sweep's
 * cutoff is kept; `ping()` resolves.
 */
import { describe, expect, it, vi } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { scopeKeyOf } from "../../src/app/lease-lost.js";
import { ExecutionPauseFencedError } from "../../src/app/lease-stopped.js";
import { EffectErasedError } from "../../src/core/erasure-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { BeginUndoAnswer, UndoScope } from "../../src/infrastructure/execution-undo.js";
import { stepIdentityOf } from "../../src/infrastructure/step-rows.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import {
  InMemoryExecutionLeaseRepository,
  takenOverFromOf,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { inMemoryPendingByCounters } from "../../src/infrastructure/in-memory-outbound-call-settle.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import { keyOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { intentOf } from "../../src/testing/contracts/outbound-call-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";

/** One instance's lease and outbound-call stores over a new database. */
function storesOn() {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const application = applicationContextOf({
    ...{ name: "store-application", version: "1.0.0", instanceId: "instance-1" },
    ...{ startedAt: clock.now(), profiles: ["test"] },
  });
  const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
  const calls = new InMemoryOutboundCallRepository(storeClockOf(clock), database, leases);
  return { clock, database, leases, calls };
}

async function heldIn({ leases }: ReturnType<typeof storesOn>, executionId = "execution-1") {
  const lease = await leases.acquire("default", executionId, hours(1));
  if (lease === undefined) throw new Error("the lease is held");
  return lease;
}

const ROW = treeKeyOf("default", "execution-1");

describe("#533: the in-memory lease store", () => {
  it("a yield marks the held lease's row yielded, still its holder's", async () => {
    const stores = storesOn();
    const lease = await heldIn(stores);

    await expect(stores.leases.yield(lease)).resolves.toBeTypeOf("number");

    expect(stores.database.executionLeases.get(ROW)).toMatchObject({
      released: false,
      isYielded: true,
      lease: { token: 1 },
    });
  });

  it("a yield of a lease no longer held marks nothing", async () => {
    const stores = storesOn();
    const lease = await heldIn(stores);
    await stores.leases.release(lease);

    await expect(stores.leases.yield(lease)).resolves.toBeUndefined();

    expect(stores.database.executionLeases.get(ROW)?.isYielded).toBeUndefined();
  });

  it("a take with no stored lease names no previous holder, whatever the expiry says", () => {
    expect(takenOverFromOf(undefined, true)).toEqual({});
  });

  it("ping() resolves", async () => {
    await expect(storesOn().leases.ping()).resolves.toBeUndefined();
  });

  it("claimExecutionId rejects with ExecutionError.Erased for an erased tree", async () => {
    const stores = storesOn();
    await stores.leases.markErased({ tenantId: "default", rootExecutionId: "erased-root" });

    await expect(
      stores.leases.claimExecutionId({
        tenantId: "default",
        executionId: "child-1",
        rootExecutionId: "erased-root",
      }),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
  });
});

describe("#533: the in-memory outbound-call store", () => {
  it("recording an intent raises the scope's mark to its token", async () => {
    const stores = storesOn();
    const key = keyOf(await heldIn(stores));

    await stores.calls.saveIfAbsent(key, intentOf(key));

    expect(stores.database.fencedEffectMarks.get(key.scopeKey)?.highestToken).toBe(1);
  });

  it("an attempt ends once: its owner cannot end it again", async () => {
    const stores = storesOn();
    const key = keyOf(await heldIn(stores));
    await stores.calls.saveIfAbsent(key, intentOf(key));
    await stores.calls.markCompleted(key, "owner-1", '{"chargeId":"ch-1"}', null);

    const again = await stores.calls.markFailed(
      key,
      "owner-1",
      {
        name: "Error",
        code: "Error",
        message: "late",
      },
      null,
    );

    expect(again).toBe(false);
    expect(await stores.calls.findByKey(key)).toMatchObject({
      status: OutboundCallStatus.Completed,
      result: '{"chargeId":"ch-1"}',
    });
  });

  it("an intent whose expiry is exactly now goes, one expiring later or never stays", async () => {
    const stores = storesOn();
    const [early, late] = [keyOf(await heldIn(stores)), keyOf(await heldIn(stores, "execution-2"))];
    await stores.calls.saveIfAbsent(early, intentOf(early));
    await stores.calls.markCompleted(early, "owner-1", "{}", stores.clock.now());
    await stores.clock.advance(seconds(1));
    await stores.calls.saveIfAbsent(late, intentOf(late));
    await stores.calls.markCompleted(
      late,
      "owner-1",
      "{}",
      new Date(stores.clock.now().getTime() + seconds(1)),
    );

    await expect(stores.calls.deleteExpired(stores.clock.now())).resolves.toBe(1);

    expect(await stores.calls.findByKey(early)).toBeUndefined();
    expect(await stores.calls.findByKey(late)).toMatchObject({
      status: OutboundCallStatus.Completed,
    });
  });

  it("ping() resolves", async () => {
    await expect(storesOn().calls.ping()).resolves.toBeUndefined();
  });

  it("saveIfAbsent records ownerId and threadId in outboundCallScopes only when present", async () => {
    const stores = storesOn();
    const lease = await heldIn(stores);
    const keyed = effectKeyForTesting(keyOf(lease, "with-keys"), {
      ownerId: "owner-1",
      threadId: "thread-1",
    });
    const bare = keyOf(lease, "without-keys");

    await stores.calls.saveIfAbsent(keyed, intentOf(keyed));
    await stores.calls.saveIfAbsent(bare, intentOf(bare));

    expect(stores.database.outboundCallScopes.get(stepIdentityOf(keyed))).toStrictEqual({
      ownerId: "owner-1",
      threadId: "thread-1",
    });
    expect(stores.database.outboundCallScopes.get(stepIdentityOf(bare))).toStrictEqual({});
  });

  it("eraseData tombstones matching intents and refuses reads, inserts and updates with EffectErasedError", async () => {
    const stores = storesOn();
    const lease = await heldIn(stores);
    const key = effectKeyForTesting(keyOf(lease, "charge"), {
      ownerId: "owner-1",
      threadId: "thread-1",
    });
    const missing = keyOf(lease, "missing");
    await stores.calls.saveIfAbsent(key, intentOf(key));
    await expect(stores.calls.findByKey(missing)).resolves.toBeUndefined();

    const report = await stores.calls.eraseData({
      scope: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(report.tombstoned).toEqual({ outbound_calls: 1 });
    await expect(stores.calls.findByKey(key)).rejects.toBeInstanceOf(EffectErasedError);
    await expect(stores.calls.saveIfAbsent(key, intentOf(key))).rejects.toBeInstanceOf(
      EffectErasedError,
    );
    await expect(stores.calls.markCompleted(key, "owner-1", "{}", null)).rejects.toBeInstanceOf(
      EffectErasedError,
    );
  });

  it("inMemoryPendingByCounters returns [] early without scanning outboundCalls when counters is empty", () => {
    const stores = storesOn();
    const iterSpy = vi.spyOn(stores.database.outboundCalls, Symbol.iterator);

    expect(inMemoryPendingByCounters(stores.database, [])).toEqual([]);
    expect(iterSpy).not.toHaveBeenCalled();
  });
});

describe("in-memory undo edges", () => {
  it("refuses UndoScope.Tree under a child lease with the exact TypeError message", async () => {
    const stores = storesOn();
    const tree = { tenantId: "default", rootExecutionId: "root-1" };
    await stores.leases.claimExecutionId({
      tenantId: tree.tenantId,
      executionId: "child-1",
      rootExecutionId: tree.rootExecutionId,
    });
    const child = await heldIn(stores, "child-1");

    await expect(
      stores.leases.beginUndo(
        tree,
        {
          leaseExecutionId: child.rootExecutionId,
          token: child.token,
          holderInstanceId: child.holderInstanceId,
        },
        { undoId: "u-tree", scope: UndoScope.Tree },
      ),
    ).rejects.toThrow("the undo of a whole tree begins under the lease of its root only");
  });

  it("treats a lease expiring at exact now as lost for beginUndo and finishUndo", async () => {
    const stores = storesOn();
    const tree = { tenantId: "default", rootExecutionId: "root-1" };
    const lease = await stores.leases.acquire(tree.tenantId, tree.rootExecutionId, seconds(10));
    if (lease === undefined) throw new Error("the lease is held");
    const caller = {
      leaseExecutionId: lease.rootExecutionId,
      token: lease.token,
      holderInstanceId: lease.holderInstanceId,
    };
    await stores.clock.advance(seconds(10));

    expect(
      await stores.leases.beginUndo(tree, caller, { undoId: "u-exp", scope: UndoScope.Part }),
    ).toBe(BeginUndoAnswer.LeaseLost);
    expect(await stores.leases.finishUndo(tree, caller, "u-exp")).toBe(false);
  });

  it("fences a child undo when no root lease row exists and populates ExecutionPauseFencedError details", async () => {
    const stores = storesOn();
    const tree = { tenantId: "default", rootExecutionId: "root-1" };
    await stores.leases.claimExecutionId({
      tenantId: tree.tenantId,
      executionId: "child-1",
      rootExecutionId: tree.rootExecutionId,
    });
    const child = await heldIn(stores, "child-1");
    await stores.leases.requestPause(tree, { mode: InterruptMode.Immediate, reason: "maint" });
    const caller = {
      leaseExecutionId: child.rootExecutionId,
      token: child.token,
      holderInstanceId: child.holderInstanceId,
    };

    const caught = await stores.leases
      .beginUndo(tree, caller, { undoId: "u-paused", scope: UndoScope.Part })
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(ExecutionPauseFencedError);
    expect(caught).toMatchObject({
      tenantId: tree.tenantId,
      rootExecutionId: tree.rootExecutionId,
      scopeKey: scopeKeyOf(tree.tenantId, child.rootExecutionId),
      leaseExecutionId: child.rootExecutionId,
      token: child.token,
      effect: "undo",
    });
  });
});
