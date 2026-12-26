import { ExecutionError } from "../../src/core/error-families/run-errors.js";
/**
 * #533 item 3 — the in-memory fenced-effect store and the contract's base class at their edges: the
 * transactions of one scope wait for each other even when a write is asynchronous, and each scope's
 * lock is gone once its last transaction settled; a result and a mark expiring at the sweep's now
 * are removed; the scope's mark is the highest token that wrote or replayed it; a step's replay names
 * no origin; the entry checks run in their order (name, business key, the key's shape) and a key's
 * join is its own; a result of exactly `maxResultSize` bytes is stored.
 */
import { EffectErasedError } from "../../src/core/erasure-errors.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { stepIdentityOf } from "../../src/infrastructure/step-rows.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import { storeMismatch } from "../../src/infrastructure/idempotency-errors.js";
import { describe, expect, it } from "vitest";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import {
  ExecutionLeaseRepository,
  InMemoryExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { IdempotencyRunStatus } from "../../src/infrastructure/fenced-effect.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFencedEffectRepository } from "../../src/infrastructure/in-memory-fenced-effect.repository.js";
import {
  erasedCallOf,
  foundFor,
  isCallEmptied,
} from "../../src/infrastructure/in-memory-outbound-call-rows.js";
import {
  inMemoryPendingSince,
  inMemorySentWith,
} from "../../src/infrastructure/in-memory-outbound-call-settle.js";
import { settledOf } from "../../src/infrastructure/outbound-call-changes.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import { keyOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, seconds, type Bytes } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";

/** One instance's stores over a new database. */
function storesOn() {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const application = applicationContextOf({
    ...{ name: "fenced-application", version: "1.0.0", instanceId: "instance-1" },
    ...{ startedAt: clock.now(), profiles: ["test"] },
  });
  const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
  const effects = new InMemoryFencedEffectRepository(storeClockOf(clock), database, leases);
  return { clock, database, leases, effects };
}

async function held(leases: ExecutionLeaseRepository, executionId = "execution-1") {
  const lease = await leases.acquire("default", executionId, hours(1));
  if (lease === undefined) throw new Error("the lease is held");
  return lease;
}

/** A gate the test opens. */
function closedGate(): { readonly passed: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    passed,
    open: () => {
      open();
    },
  };
}

const settled = async (): Promise<void> => {
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A write that says it started, then waits at `gate`. */
const startedAt =
  (started: string[], name: string, gate?: Promise<void>) => async (): Promise<object> => {
    started.push(name);
    await gate;
    return { receipt: name };
  };

describe("#533: one scope's transactions, in turn", () => {
  it("a second key of the scope waits for an asynchronous write of the first", async () => {
    const { leases, effects } = storesOn();
    const lease = await held(leases);
    const [gate, started] = [closedGate(), [] as string[]];

    const calls = [
      effects.runOnce(keyOf(lease, "charge"), startedAt(started, "charge", gate.passed)),
      effects.runOnce(keyOf(lease, "notify"), startedAt(started, "notify")),
    ];
    await settled();
    const startedWhileWaiting = [...started];
    gate.open();
    await Promise.all(calls);

    expect(startedWhileWaiting).toEqual(["charge"]);
    expect(started).toEqual(["charge", "notify"]);
  });

  it("a third key waits for the second, though the first ended meanwhile", async () => {
    const { leases, effects } = storesOn();
    const lease = await held(leases);
    const [first, second, started] = [closedGate(), closedGate(), [] as string[]];
    const one = effects.runOnce(keyOf(lease, "a"), startedAt(started, "a", first.passed));
    const two = effects.runOnce(keyOf(lease, "b"), startedAt(started, "b", second.passed));
    first.open();
    await one;
    await settled();

    const three = effects.runOnce(keyOf(lease, "c"), startedAt(started, "c"));
    await settled();
    const startedBeforeTheSecondEnded = [...started];
    second.open();
    await Promise.all([two, three]);

    expect(startedBeforeTheSecondEnded).toEqual(["a", "b"]);
    expect(started).toEqual(["a", "b", "c"]);
  });

  it("the scope's lock is gone once its last transaction settled", async () => {
    const { database, leases, effects } = storesOn();
    const lease = await held(leases);

    await effects.runOnce(keyOf(lease), () => ({ receipt: "r" }));
    await settled();

    expect(database.fencedEffectLocks.size).toBe(0);
  });

  it("ping() resolves", async () => {
    await expect(storesOn().effects.ping()).resolves.toBeUndefined();
  });
});

describe("#533: the scope's mark and the sweep", () => {
  it("the mark is the token that wrote the scope", async () => {
    const { database, leases, effects } = storesOn();
    const lease = await held(leases);

    await effects.runOnce(keyOf(lease), () => ({ receipt: "r" }));

    expect(database.fencedEffectMarks.get(keyOf(lease).scopeKey)?.highestToken).toBe(1);
  });

  it("a replay under a newer token raises the mark to it", async () => {
    const { database, leases, effects } = storesOn();
    const first = await held(leases);
    await effects.runOnce(keyOf(first), () => ({ receipt: "r" }));
    await leases.release(first);
    const second = await held(leases);

    const replay = await effects.runOnce(keyOf(second), () => ({ receipt: "again" }));

    expect(replay.status).toBe(IdempotencyRunStatus.Replayed);
    expect(database.fencedEffectMarks.get(keyOf(second).scopeKey)?.highestToken).toBe(2);
  });

  it("a result and a mark expiring exactly now are removed, and counted; one with no expiry is kept", async () => {
    const { clock, database, leases, effects } = storesOn();
    const lease = await held(leases);
    await effects.runOnce(keyOf(lease), () => ({ receipt: "r" }));
    await expect(effects.deleteExpired(clock.now())).resolves.toBe(0);
    expect([database.fencedEffectResults.size, database.fencedEffectMarks.size]).toEqual([1, 1]);

    await effects.runOnce(
      effectKeyForTesting(keyOf(lease, "ends"), { expiresAt: clock.now() }),
      () => ({ receipt: "r" }),
    );
    await expect(effects.deleteExpired(clock.now())).resolves.toBe(1);
    // the scope's mark holds the latest expiry written under it: Forever
    expect([database.fencedEffectResults.size, database.fencedEffectMarks.size]).toEqual([1, 1]);
  });

  it("a step's replay names no origin: the outcome has no replayedFrom at all", async () => {
    const { leases, effects } = storesOn();
    const key = keyOf(await held(leases));
    await effects.runOnce(key, () => ({ receipt: "r" }));

    const replay = await effects.runOnce(key, () => ({ receipt: "again" }));

    expect(replay).toStrictEqual({
      status: IdempotencyRunStatus.Replayed,
      result: { receipt: "r" },
      token: 1,
    });
  });
});

describe("#533: the base class's entry checks", () => {
  it("the name first: a bad name and a bad business key is IdempotencyError.InvalidName", async () => {
    const { leases, effects } = storesOn();
    const key = effectKeyForTesting(keyOf(await held(leases)), {
      name: "no spaces",
      businessKey: "a\u0001b",
    });

    await expect(effects.runOnce(key, () => ({}))).rejects.toBeInstanceOf(
      IdempotencyError.InvalidName,
    );
  });

  it("then the business key: a bad one with a bad scope is IdempotencyError.InvalidKey", async () => {
    const { leases, effects } = storesOn();
    const key = effectKeyForTesting(keyOf(await held(leases)), {
      scopeKey: "other:scope",
      businessKey: "a\u0001b",
    });

    await expect(effects.runOnce(key, () => ({}))).rejects.toBeInstanceOf(
      IdempotencyError.InvalidKey,
    );
  });

  it("a key whose scope does not match its parts is an IdempotencyError.InvalidKey", async () => {
    const { leases, effects } = storesOn();
    const key = effectKeyForTesting(keyOf(await held(leases)), { scopeKey: "other:scope" });

    await expect(effects.runOnce(key, () => ({}))).rejects.toMatchObject({
      name: "IdempotencyError.InvalidKey",
      message: expect.stringContaining("not a fenced effect key") as unknown,
    });
  });

  it("two keys whose parts run together are not one join: each runs its own transaction", async () => {
    const { leases, effects } = storesOn();
    const first = await held(leases);
    await leases.release(first);
    const lease = await held(leases);
    // "charge" at token 12 and "charge1" at token 2 read alike without a separator between the parts
    const stale = effectKeyForTesting(keyOf(lease, "charge"), { token: 12 });

    const [refused, ran] = await Promise.allSettled([
      effects.runOnce(stale, () => ({ receipt: "stale" })),
      effects.runOnce(keyOf(lease, "charge1"), () => ({ receipt: "ran" })),
    ]);

    expect(refused).toMatchObject({
      status: "rejected",
      reason: expect.any(ExecutionError.Fenced),
    });
    expect(ran).toMatchObject({ status: "fulfilled", value: { status: IdempotencyRunStatus.Ran } });
  });

  it("a result of exactly maxResultSize bytes is stored", async () => {
    const result = { receipt: "r" };
    const size = Buffer.byteLength(JSON.stringify(result), "utf8") as Bytes;
    const { leases, effects } = storesOn();

    const outcome = await effects.runOnce(
      effectKeyForTesting(keyOf(await held(leases)), { maxResultSize: size }),
      () => result,
    );

    expect(outcome.status).toBe(IdempotencyRunStatus.Ran);
  });
});

describe("#909, #1117, #1336: a tree's cancel mark in memory", () => {
  const tree = { tenantId: "default", rootExecutionId: "execution-1" };
  const ROW = "default\u0000execution-1";

  it("is stamped on the tree's fence row at the first request and kept when asked again", async () => {
    const { clock, database, leases } = storesOn();
    await held(leases);
    await leases.requestCancel(tree);
    const stamped = clock.now().getTime();
    await clock.advance(seconds(60));
    await leases.requestCancel(tree);

    expect(database.treeFences.get(ROW)?.cancelRequestedAt).toBe(stamped);
    expect(database.executionLeases.get(ROW)).not.toHaveProperty("cancelRequestedAt");
  });

  it("no sweep lifts it, the tree retired or not, at any cutoff: its write is still refused", async () => {
    const { clock, database, leases, effects } = storesOn();
    const lease = await held(leases);
    const key = keyOf(lease);
    await leases.requestCancel(tree);
    await clock.advance(seconds(60));
    await effects.deleteExpired(new Date(clock.now().getTime() + seconds(60)));
    await expect(effects.runOnce(key, () => ({}))).rejects.toBeInstanceOf(
      ExecutionError.CancelFenced,
    );
    await leases.retire(lease);

    await effects.deleteExpired(new Date(clock.now().getTime() + seconds(60)));

    expect(database.executionLeases.get(ROW)).toMatchObject({ isRetired: true });
    expect(database.treeFences.get(ROW)?.cancelRequestedAt).toBeDefined();
  });

  it("a cancel before the first acquire is a fence row and no lease row, and the acquire is token 1 and keeps the mark", async () => {
    const { database, leases } = storesOn();
    await leases.requestCancel(tree);

    expect(database.executionLeases.get(ROW)).toBeUndefined();
    expect(database.treeFences.get(ROW)?.cancelRequestedAt).toBeDefined();
    const lease = await held(leases);
    expect(lease).toMatchObject({ token: 1 });
    expect(lease.takenOverFrom).toBeUndefined();
    expect(database.treeFences.get(ROW)?.cancelRequestedAt).toBeDefined();
  });

  it("no write of the lease row touches the mark: renew, yield, reclaim, release, a takeover", async () => {
    const { clock, database, leases } = storesOn();
    const lease = await held(leases);
    await leases.requestCancel(tree);
    const mark = database.treeFences.get(ROW)?.cancelRequestedAt;
    await leases.renew(lease, seconds(30));
    await leases.yield(lease);
    const reclaimed = await leases.reclaim(lease, seconds(30));
    if (reclaimed === undefined) throw new Error("the holder reclaims its yielded lease");
    await leases.release(reclaimed);
    await held(leases);
    await clock.advance(hours(2));
    await held(leases);

    expect(mark).toBeDefined();
    expect(database.treeFences.get(ROW)?.cancelRequestedAt).toBe(mark);
  });
});

describe("#533: a store beside another lease store", () => {
  it("IdempotencyError.StoreMismatch names both stores and the fix", () => {
    const error = storeMismatch({
      fencedEffectRepository: "InMemoryFencedEffectRepository",
      leaseRepository: "SqliteExecutionLeaseRepository",
      expectedLeaseRepository: "InMemoryExecutionLeaseRepository",
    });

    expect(error.name).toBe("IdempotencyError.StoreMismatch");
    expect(error.message).toBe(
      "InMemoryFencedEffectRepository checks the leases of InMemoryExecutionLeaseRepository, but the application's leases are in SqliteExecutionLeaseRepository: list the idempotency store of that lease store's database in @Application({ providers })",
    );
  });
});

describe("#1471: erasure and scope keys on the in-memory fenced-effect store", () => {
  it("records ownerId and threadId on stored rows only when present", async () => {
    const { database, leases, effects } = storesOn();
    const lease = await held(leases);
    const keyed = effectKeyForTesting(keyOf(lease, "with-keys"), {
      ownerId: "owner-1",
      threadId: "thread-1",
    });
    const bare = keyOf(lease, "without-keys");

    await effects.runOnce(keyed, () => ({ ok: 1 }));
    await effects.runOnce(bare, () => ({ ok: 2 }));

    const keyedRow = database.fencedEffectResults.get(stepIdentityOf(keyed));
    const bareRow = database.fencedEffectResults.get(stepIdentityOf(bare));
    expect(keyedRow).toMatchObject({
      tenantId: "default",
      rootExecutionId: "execution-1",
      ownerId: "owner-1",
      threadId: "thread-1",
    });
    expect(bareRow).toBeDefined();
    expect(Object.keys(bareRow ?? {})).not.toContain("ownerId");
    expect(Object.keys(bareRow ?? {})).not.toContain("threadId");
  });

  it("eraseData tombstones matching rows and refuses subsequent replays with EffectErasedError", async () => {
    const { leases, effects } = storesOn();
    const lease = await held(leases);
    const key = effectKeyForTesting(keyOf(lease, "charge"), {
      ownerId: "owner-1",
      threadId: "thread-1",
    });
    await effects.runOnce(key, () => ({ chargeId: "ch-1" }));

    const report = await effects.eraseData({
      scope: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(report.tombstoned).toEqual({ fenced_effect_results: 1 });
    await expect(effects.runOnce(key, () => ({ chargeId: "ch-2" }))).rejects.toBeInstanceOf(
      EffectErasedError,
    );
  });

  it("refuses any write on a tree marked erased with ExecutionError.Erased", async () => {
    const { leases, effects } = storesOn();
    const lease = await held(leases);
    await leases.markErased({ tenantId: "default", rootExecutionId: "execution-1" });

    await expect(
      effects.runOnce(keyOf(lease, "after-erase"), () => ({ ok: 1 })),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
  });
});

describe("in-memory outbound call rows, settling and changes", () => {
  const sampleCall = (overrides: Partial<OutboundCallRecord> = {}): OutboundCallRecord => ({
    tenantId: "default",
    rootExecutionId: "execution-1",
    executionId: "execution-1",
    leaseExecutionId: "execution-1",
    workflow: "charge-workflow",
    name: "charge",
    target: "bank",
    operation: "transfer",
    idempotencyKey: "k-1",
    request: "",
    status: OutboundCallStatus.Pending,
    attempt: 1,
    attemptOwner: "owner-1",
    token: 1,
    step: { nodeId: "n-1", visitNumber: 1 },
    recordedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });

  it("foundFor with attemptOwner returns undefined when no row is stored", async () => {
    const { database, leases } = storesOn();
    const key = keyOf(await held(leases), "missing");

    expect(foundFor(database, key, "owner-1").found).toBeUndefined();
  });

  it("isCallEmptied checks request, result, failure.message, settlement.actor and settlement.reason", () => {
    const failure = { name: "Error", code: "ERR", message: "" };
    const settlement = { outcome: "executed" as const, settledAt: "2026-01-01T00:00:00.000Z" };

    expect(isCallEmptied(sampleCall())).toBe(true);
    expect(isCallEmptied(sampleCall({ failure }))).toBe(true);
    expect(isCallEmptied(sampleCall({ settlement }))).toBe(true);
    expect(isCallEmptied(sampleCall({ request: "{}" }))).toBe(false);
    expect(isCallEmptied(sampleCall({ result: "{}" }))).toBe(false);
    expect(isCallEmptied(sampleCall({ result: "" }))).toBe(false);
    expect(isCallEmptied(sampleCall({ failure: { ...failure, message: "boom" } }))).toBe(false);
    expect(isCallEmptied(sampleCall({ settlement: { ...settlement, actor: { id: "a" } } }))).toBe(
      false,
    );
    expect(isCallEmptied(sampleCall({ settlement: { ...settlement, reason: "why" } }))).toBe(false);
    expect(
      isCallEmptied(sampleCall({ request: "{}", failure: undefined, settlement: undefined })),
    ).toBe(false);
    expect(isCallEmptied(sampleCall({ request: "{}", settlement: undefined }))).toBe(false);
    expect(
      isCallEmptied(
        sampleCall({ request: "{}", settlement: { ...settlement, actor: { id: "a" } } }),
      ),
    ).toBe(false);
  });

  it("erasedCallOf empties request, deletes result, keeps absence of failure/settlement, and strips settlement actor/reason", () => {
    const bare = erasedCallOf(sampleCall({ request: '{"p":1}', result: '{"ok":1}' }));
    expect(bare.request).toBe("");
    expect("result" in bare).toBe(false);
    expect("failure" in bare).toBe(false);
    expect("settlement" in bare).toBe(false);

    const rich = erasedCallOf(
      sampleCall({
        request: '{"p":1}',
        result: '{"ok":1}',
        failure: { name: "Error", code: "declined", message: "card 4242" },
        settlement: {
          outcome: "executed",
          settledAt: "2026-01-01T00:00:00.000Z",
          actor: { id: "ada", orgId: "bank" },
          reason: "checked books",
        },
      }),
    );
    expect(rich.request).toBe("");
    expect("result" in rich).toBe(false);
    expect(rich.failure).toStrictEqual({ name: "Error", code: "declined", message: "" });
    expect(rich.settlement).toStrictEqual({
      outcome: "executed",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("inMemorySentWith skips erased rows, keeps unscoped rows, and orders pending newest-first then ended newest-first", () => {
    const database = new InMemoryDatabase();
    database.outboundCalls.set(
      "r1",
      sampleCall({ status: OutboundCallStatus.Completed, attempt: 1 }),
    );
    database.outboundCalls.set(
      "r2",
      sampleCall({ status: OutboundCallStatus.Pending, attempt: 2 }),
    );
    database.outboundCalls.set("r3", sampleCall({ status: OutboundCallStatus.Failed, attempt: 3 }));
    database.outboundCalls.set(
      "r4",
      sampleCall({ status: OutboundCallStatus.Pending, attempt: 4 }),
    );
    database.outboundCalls.set(
      "r5",
      sampleCall({ status: OutboundCallStatus.Pending, attempt: 5 }),
    );
    database.outboundCallScopes.set("r5", { isErased: true });
    database.outboundCallScopes.set("r4", { ownerId: "o-1" });

    const sent = inMemorySentWith(database, "default", "k-1");

    expect(sent.map((entry) => entry.row)).toEqual(["r4", "r2", "r3", "r1"]);
  });

  it("inMemoryPendingSince counts stale non-erased pending calls and returns the oldest", () => {
    const database = new InMemoryDatabase();
    database.outboundCalls.set(
      "erased",
      sampleCall({ attemptStartedAt: "2026-01-01T00:00:00.000Z", attempt: 1 }),
    );
    database.outboundCallScopes.set("erased", { isErased: true });
    database.outboundCalls.set(
      "newer",
      sampleCall({ attemptStartedAt: "2026-01-01T00:02:00.000Z", attempt: 2 }),
    );
    database.outboundCalls.set(
      "oldest",
      sampleCall({ attemptStartedAt: "2026-01-01T00:01:00.000Z", attempt: 3 }),
    );

    const stale = inMemoryPendingSince(database, new Date("2026-01-01T00:05:00.000Z"));

    expect(stale.count).toBe(2);
    expect(stale.oldest?.attempt).toBe(3);
    const empty = inMemoryPendingSince(
      new InMemoryDatabase(),
      new Date("2026-01-01T00:05:00.000Z"),
    );
    expect(empty.count).toBe(0);
    expect("oldest" in empty).toBe(false);
  });

  it("settledOf omits the settlement property when neither the record nor the settling has one", () => {
    const found = sampleCall();
    const settled = settledOf(
      found,
      {
        tenantId: "default",
        idempotencyKey: "k-1",
        expected: { status: OutboundCallStatus.Pending, attempt: 1, attemptOwner: "owner-1" },
        ending: { status: OutboundCallStatus.Completed, result: "{}" },
        expiresAt: null,
      },
      "2026-01-01T00:01:00.000Z",
    );

    expect(settled).toBeDefined();
    expect("settlement" in (settled ?? {})).toBe(false);
  });
});
