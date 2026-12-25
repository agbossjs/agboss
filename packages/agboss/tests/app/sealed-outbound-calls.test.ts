/**
 * #1763: an outbound call's request and result sealed at rest — what the store holds, which key opens it, what a seal
 * is bound to, what is refused, and that everything else is the store's own.
 */
import { describe, expect, it, vi } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import {
  CheckpointUnsealError,
  UnsealReason,
  type SealKeys,
} from "../../src/app/sealed-checkpointer.js";
import { SealingOutboundCallsRepository } from "../../src/app/sealed-outbound-calls.js";
import { holdReasonOf } from "../../src/app/hold-reason.js";
import { targetOf } from "../../src/app/store-call-bound.js";
import { InMemoryOutboundCallRepository, OutboundCallStatus } from "../../src/index.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import type {
  OutboundCallEnding,
  OutboundCallRecord,
} from "../../src/infrastructure/outbound-call-record.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { businessKeyOf, keyOf, leaseOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { intentOf } from "../../src/testing/contracts/outbound-call-data.js";
import { storeClockOf } from "../helpers/store-clock.js";

const CARD = "4111-1111-1111-1111";
const PIN = "pin-9731";
const REQUEST = JSON.stringify({ cardNumber: CARD });
const RESULT = JSON.stringify({ pin: PIN });
const FAILURE = {
  name: "PaymentError",
  code: "payments.refused",
  message: `card ${CARD} was refused`,
};
const CURRENT: SealKeys = { key: "key-a" };

function world() {
  const clock = storeClockOf(new VirtualClock());
  const database = new InMemoryDatabase();
  const application = applicationContextOf({
    ...{ name: "sealed-application", version: "1.0.0", instanceId: "instance-1" },
    ...{ startedAt: new Date(0), profiles: ["test"] },
  });
  const leases = new InMemoryExecutionLeaseRepository(clock, application, database);
  const store = new InMemoryOutboundCallRepository(clock, database, leases);
  const sealing = (keys: SealKeys = CURRENT) => new SealingOutboundCallsRepository(store, keys);
  const rows = (): OutboundCallRecord[] => [...database.outboundCalls.values()];
  /** Changes the one row as someone with access to the store could. */
  const tampered = (change: (row: OutboundCallRecord) => Partial<OutboundCallRecord>): void => {
    for (const [id, row] of database.outboundCalls)
      database.outboundCalls.set(id, { ...row, ...change(row) });
  };
  return { leases, store, sealing, rows, tampered };
}

const refusalOf = async (call: Promise<unknown>): Promise<CheckpointUnsealError> => {
  const error = await call.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(CheckpointUnsealError);
  return error as CheckpointUnsealError;
};

/** A completed call of `execution-1`, sealed under `keys`. */
async function completed(keys: SealKeys = CURRENT) {
  const it = world();
  const lease = await leaseOf(it);
  const key = keyOf(lease);
  const calls = it.sealing(keys);
  expect(await calls.saveIfAbsent(key, intentOf(key, { request: REQUEST }))).toBe(true);
  expect(await calls.markCompleted(key, "owner-1", RESULT, null)).toBe(true);
  return { ...it, lease, key, calls };
}

const treeOf = (calls: SealingOutboundCallsRepository) =>
  calls.findAllByTenantIdAndRootExecutionId("default", "execution-1");

describe("#1763: what the store holds and what a read gives", () => {
  it("the row holds neither value, every read gives both as recorded", async () => {
    const { calls, key, rows } = await completed();

    expect(rows()).toHaveLength(1);
    expect(JSON.stringify(rows())).not.toContain(CARD);
    expect(JSON.stringify(rows())).not.toContain(PIN);
    expect(Object.keys(JSON.parse(rows()[0]?.request ?? "") as object)).toEqual([
      "$agboss-sealed",
      "d",
    ]);
    const status = OutboundCallStatus.Completed;
    const page = await calls.findAllByTenantIdAndStatus({ tenantId: "default", status, limit: 10 });
    for (const read of [await calls.findByKey(key), (await treeOf(calls))[0], page.items[0]])
      expect(read).toMatchObject({ request: REQUEST, result: RESULT, target: "payments" });
  });

  it("the same text is sealed under a new nonce each time", async () => {
    const { calls, lease, rows } = await completed();
    const other = keyOf(lease, "charge", "execution-1:charge-action:2");
    await calls.saveIfAbsent(other, intentOf(other, { request: REQUEST }));

    const [first, second] = rows();
    expect(first?.request).not.toBe(second?.request);
  });

  it("#1910: the request a new attempt is claimed with is sealed as the first one; a claim without one keeps it", async () => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    const calls = it.sealing();
    await calls.saveIfAbsent(key, intentOf(key));
    const claimed = async (attempt: number, own: { readonly request?: string }) => {
      const status = OutboundCallStatus.Pending;
      const read = { status, attempt: attempt - 1, attemptOwner: `owner-${String(attempt - 1)}` };
      const claim = { attempt, attemptOwner: `owner-${String(attempt)}`, ...own };
      expect(await calls.markPending(key, read, claim)).toBe(true);
      expect(JSON.stringify(it.rows())).not.toContain(CARD);
      return (await calls.findByKey(key))?.request;
    };

    expect(await claimed(2, { request: REQUEST })).toBe(REQUEST);
    expect(await claimed(3, {})).toBe(REQUEST);
  });

  it("a pending call has no result, sealed or read", async () => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    const calls = it.sealing();
    await calls.saveIfAbsent(key, intentOf(key, { request: REQUEST }));

    expect(await calls.findByKey(key)).not.toHaveProperty("result");
    expect(it.rows()[0]).not.toHaveProperty("result");
  });

  it.each([
    ["JSON", REQUEST],
    ["no JSON", "refused"],
    ["a number", "7"],
    ["null", "null"],
    ["a text marked as written with no key", JSON.stringify({ "$agboss-sealed": 0, plain: "7" })],
  ])("a call that was never sealed is refused under a key: %s", async (_, request) => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    await it.store.saveIfAbsent(key, intentOf(key, { request }));

    const error = await refusalOf(it.sealing().findByKey(key));
    expect(error.reason).toBe(UnsealReason.Plain);
    expect(holdReasonOf(error)).toBe(HoldReason.CheckpointUnreadable);
    expect((await treeOf(it.sealing()))[0]).toMatchObject({ unreadable: true });
  });

  it.each([CURRENT, undefined])("a seal that was cut anywhere is refused (%j)", async (keys) => {
    const { store, key, rows, tampered } = await completed();
    const whole = rows()[0]?.result ?? "";
    for (const length of [keys === undefined ? 18 : 2, 19, 30, whole.length - 1]) {
      const request = keys === undefined ? REQUEST : (rows()[0]?.request ?? "");
      tampered(() => ({ request, result: whole.slice(0, length) }));
      const error = await refusalOf(new SealingOutboundCallsRepository(store, keys).findByKey(key));
      expect(error.cause).toMatchObject({ fields: "result" });
      if (keys === undefined) expect(error.reason).toBe(UnsealReason.Malformed);
    }
  });

  it("a row its store cannot read is refused the same way on every call, its cause kept; another error is as it is", async () => {
    const { store, key } = await completed();
    const calls = new SealingOutboundCallsRepository(store, CURRENT);
    const intent = intentOf(key, { request: REQUEST });
    const claim = { attempt: 2, attemptOwner: "owner-2" };
    const expected = { status: OutboundCallStatus.Failed, attempt: 1, attemptOwner: "owner-1" };
    const every = (): readonly Promise<unknown>[] => [
      calls.findByKey(key),
      calls.findByKeyAndAttemptOwner(key, "owner-1"),
      calls.saveIfAbsent(key, intent),
      calls.markPending(key, expected, claim),
      calls.markCompleted(key, "owner-1", RESULT, null),
      calls.markFailed(key, "owner-1", FAILURE, null),
    ];
    const unreadable = new StoreError.UnreadableRecord({ record: "outbound call record" });
    const down = new Error("the store is down");
    for (const thrown of [unreadable, down]) {
      for (const method of [
        ...(["findByKey", "findByKeyAndAttemptOwner"] as const),
        ...(["saveIfAbsent", "markPending"] as const),
      ])
        vi.spyOn(store, method).mockRejectedValue(thrown);
      for (const call of every())
        if (thrown === down) await expect(call).rejects.toBe(down);
        else expect(await refusalOf(call)).toMatchObject({ reason: "malformed", cause: thrown });
    }
  });
});

describe("#1763: the text of a failed call's error", () => {
  /** A failed call of `execution-1`, sealed under the current key. */
  async function failed() {
    const it = world();
    const key = keyOf(await leaseOf(it));
    const calls = it.sealing();
    await calls.saveIfAbsent(key, intentOf(key, { request: REQUEST }));
    expect(await calls.markFailed(key, "owner-1", FAILURE, null)).toBe(true);
    return { ...it, key, calls };
  }

  it("rests sealed, its name and code as they are, and is read as recorded", async () => {
    const { calls, key, rows } = await failed();

    expect(JSON.stringify(rows())).not.toContain(CARD);
    expect(rows()[0]?.failure).toMatchObject({ name: FAILURE.name, code: FAILURE.code });
    const status = OutboundCallStatus.Failed;
    const page = await calls.findAllByTenantIdAndStatus({ tenantId: "default", status, limit: 10 });
    for (const read of [await calls.findByKey(key), (await treeOf(calls))[0], page.items[0]])
      expect(read?.failure).toEqual(FAILURE);
  });

  it("is bound to its own place and to its row; an erased one reads empty", async () => {
    const { calls, key, tampered } = await failed();
    tampered(({ request }) => ({ failure: { ...FAILURE, message: request } }));
    expect((await refusalOf(calls.findByKey(key))).cause).toMatchObject({ fields: "failure" });
    tampered(() => ({ failure: { ...FAILURE, message: "" } }));
    expect((await calls.findByKey(key))?.failure).toEqual({ ...FAILURE, message: "" });
  });

  it("one recorded with no key is in clear, and refused once there is a key", async () => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    const plain = new SealingOutboundCallsRepository(it.store, undefined);
    await plain.saveIfAbsent(key, intentOf(key, { request: REQUEST }));
    expect(await plain.markFailed(key, "owner-1", FAILURE, null)).toBe(true);

    expect(it.rows()[0]?.failure).toEqual(FAILURE);
    expect((await plain.findByKey(key))?.failure).toEqual(FAILURE);
    expect((await refusalOf(it.sealing().findByKey(key))).reason).toBe(UnsealReason.Plain);
  });

  it("a failure of no recorded call, or of an attempt another owner has, changes nothing", async () => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    const calls = it.sealing();

    expect(await calls.markFailed(key, "owner-1", FAILURE, null)).toBe(false);
    await calls.saveIfAbsent(key, intentOf(key, { request: REQUEST }));
    expect(await calls.markFailed(key, "owner-2", FAILURE, null)).toBe(false);
    expect(await calls.findByKey(key)).not.toHaveProperty("failure");
  });

  it("a call sealed under another key names what could not be opened", async () => {
    const { sealing, key } = await failed();
    const error = await refusalOf(sealing({ key: "key-b" }).findByKey(key));

    expect(error.message).toBe(
      "an outbound call could not be unsealed (key-lost): the application's PII secret does not open it",
    );
  });
});

describe("#1763: the keys", () => {
  it("a rotation opens what the previous key sealed and writes under the current one", async () => {
    const { sealing, key, lease } = await completed({ key: "key-old" });
    const rotating = sealing({ key: "key-new", previousKey: "key-old" });

    expect(await rotating.findByKey(key)).toMatchObject({ request: REQUEST, result: RESULT });
    const next = keyOf(lease, "charge", "execution-1:charge-action:2");
    await rotating.saveIfAbsent(next, intentOf(next, { request: REQUEST }));
    expect((await sealing({ key: "key-new" }).findByKey(next))?.request).toBe(REQUEST);
  });

  it("a lost key fails closed on every read, naming no value, and is a reason to hold the execution", async () => {
    const { sealing, key } = await completed();
    const lost = sealing({ key: "key-b", previousKey: "key-c" });
    const status = OutboundCallStatus.Completed;

    const error = await refusalOf(lost.findByKey(key));
    expect(error.reason).toBe(UnsealReason.KeyLost);
    expect(error.cause).toMatchObject({ record: "outbound call record", fields: "request" });
    expect(`${error.message}${String(error.cause)}`).not.toContain(CARD);
    expect(holdReasonOf(error)).toBe(HoldReason.CheckpointUnreadable);
    // a listing is read by people: the row is there, marked, with nothing sealed in it
    const page = await lost.findAllByTenantIdAndStatus({ tenantId: "default", status, limit: 10 });
    for (const [listed] of [await treeOf(lost), page.items]) {
      expect(listed).toMatchObject({ unreadable: true, target: "payments", status });
      expect(listed?.request).toMatch(/^<unreadable: /u);
      expect(listed?.result).toBe(listed?.request);
      expect(listed).not.toHaveProperty("failure");
    }
  });

  it("one row that no key opens hides no other of the listing", async () => {
    const { sealing, lease, key } = await completed({ key: "key-lost" });
    const calls = sealing();
    const next = keyOf(lease, "charge", "execution-1:charge-action:2");
    await calls.saveIfAbsent(next, intentOf(next, { request: REQUEST }));
    await calls.markFailed(next, "owner-1", FAILURE, null);

    const [lost, open] = await treeOf(calls);
    expect(lost).toMatchObject({ unreadable: true, name: key.name });
    expect(open).toMatchObject({ request: REQUEST, failure: FAILURE });
    expect(open).not.toHaveProperty("unreadable");
    const [first, second] = await treeOf(sealing({ key: "key-lost" }));
    expect(first).toMatchObject({ result: RESULT });
    expect(second?.failure).toMatchObject({ code: FAILURE.code });
    expect(second?.failure?.message).toMatch(/^<unreadable: /u);
  });

  it("with no key, a text that looks like an envelope is read back as it was written", async () => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    const plain = new SealingOutboundCallsRepository(it.store, undefined);
    const request = JSON.stringify({ "$agboss-sealed": 1, d: "a user's own" });
    const result = JSON.stringify({ "$agboss-sealed": 0, plain: "a user's own" });
    await plain.saveIfAbsent(key, intentOf(key, { request }));
    await plain.markCompleted(key, "owner-1", result, null);

    expect(await plain.findByKey(key)).toMatchObject({ request, result });
  });

  it.each(["", "null", "[1]", '"text"', "7", '{"$agboss-sealed":cut', "$agboss-sealed"])(
    "with no key, any text is read back as it was written: %j",
    async (message) => {
      const it = world();
      const key = keyOf(await leaseOf(it));
      const plain = new SealingOutboundCallsRepository(it.store, undefined);
      await plain.saveIfAbsent(key, intentOf(key, { request: REQUEST }));
      await plain.markFailed(key, "owner-1", { ...FAILURE, message }, null);

      expect((await plain.findByKey(key))?.failure?.message).toBe(message);
    },
  );

  it("with no key, a mark of no known kind is refused", async () => {
    const { store, key, tampered } = await completed();
    tampered(() => ({ request: JSON.stringify({ "$agboss-sealed": 0, plain: 7 }) }));

    const plain = new SealingOutboundCallsRepository(store, undefined);
    expect((await refusalOf(plain.findByKey(key))).reason).toBe(UnsealReason.Malformed);
  });

  it("no key any more: a sealed call is refused, a plain one written and read as it is", async () => {
    const { store, key, lease, rows } = await completed();
    const plain = new SealingOutboundCallsRepository(store, undefined);

    expect((await refusalOf(plain.findByKey(key))).reason).toBe(UnsealReason.KeyLost);
    const next = keyOf(lease, "charge", "execution-1:charge-action:2");
    await plain.saveIfAbsent(next, intentOf(next, { request: REQUEST }));
    await plain.markCompleted(next, "owner-1", RESULT, null);
    expect(rows()[1]).toMatchObject({ request: REQUEST, result: RESULT });
    expect(await plain.findByKey(next)).toMatchObject({ request: REQUEST, result: RESULT });
  });
});

describe("#1843: a call settled outside its lease is sealed like every other", () => {
  /** A pending call under `keys`, and what settles it with `ending`. */
  async function pending(keys: SealKeys | undefined = CURRENT) {
    const it = world();
    const key = keyOf(await leaseOf(it));
    const calls = new SealingOutboundCallsRepository(it.store, keys);
    const intent = intentOf(key, { request: REQUEST });
    await calls.saveIfAbsent(key, intent);
    const { idempotencyKey, attempt, attemptOwner } = intent;
    const settle = (ending: OutboundCallEnding, by = calls) =>
      by.settle({
        ...{ tenantId: key.tenantId, idempotencyKey, ending, expiresAt: null },
        expected: { status: OutboundCallStatus.Pending, attempt, attemptOwner },
      });
    return { ...it, key, calls, idempotencyKey, settle };
  }
  const EXECUTED = { status: OutboundCallStatus.Completed, result: RESULT } as const;
  const NOT_EXECUTED = { status: OutboundCallStatus.Failed, failure: FAILURE } as const;

  it("the result an operator gives does not rest in clear, and every read gives it", async () => {
    const { calls, key, idempotencyKey, rows, settle } = await pending();

    expect(await settle(EXECUTED)).toBe(true);

    expect(JSON.stringify(rows())).not.toContain(PIN);
    expect(await calls.findByKey(key)).toMatchObject({ request: REQUEST, result: RESULT });
    expect(await calls.findByTenantIdAndIdempotencyKey(key.tenantId, idempotencyKey)).toMatchObject(
      { request: REQUEST, result: RESULT },
    );
  });

  it("the failure's text is sealed, its name and code are not", async () => {
    const { calls, key, rows, settle } = await pending();

    expect(await settle(NOT_EXECUTED)).toBe(true);

    expect(JSON.stringify(rows())).not.toContain(CARD);
    expect(rows()[0]?.failure).toMatchObject({ name: FAILURE.name, code: FAILURE.code });
    expect((await calls.findByKey(key))?.failure).toEqual(FAILURE);
  });

  it("with no key the end is kept as it is, and one that looks like an envelope is read back as written", async () => {
    const it = await pending();
    const plain = new SealingOutboundCallsRepository(it.store, undefined);
    const result = JSON.stringify({ "$agboss-sealed": 1, d: "a user's own" });
    it.tampered(() => ({ request: REQUEST }));

    expect(await it.settle({ ...EXECUTED, result }, plain)).toBe(true);

    expect(await plain.findByKey(it.key)).toMatchObject({ request: REQUEST, result });
  });

  it("a call of another tenant, or of another key, is not settled", async () => {
    const { calls, key, rows, idempotencyKey, settle } = await pending();
    const [before] = rows();

    const asked = {
      ending: EXECUTED,
      expiresAt: null,
      expected: { ...intentOf(key), status: OutboundCallStatus.Pending },
    };
    expect(await calls.settle({ ...asked, tenantId: "acme", idempotencyKey })).toBe(false);
    expect(await calls.settle({ ...asked, tenantId: key.tenantId, idempotencyKey: "none" })).toBe(
      false,
    );
    expect(rows()).toEqual([before]);
    expect(await settle(EXECUTED)).toBe(true);
  });

  it("a call no key opens is shown marked to who settles it and to the look at the pending ones, and can be settled", async () => {
    const it = await pending();
    const other = it.sealing({ key: "key-b" });

    const marked = { unreadable: true, idempotencyKey: it.idempotencyKey, target: "payments" };
    const found = await other.findByTenantIdAndIdempotencyKey(it.key.tenantId, it.idempotencyKey);
    expect(found).toMatchObject(marked);
    expect(found?.request).toMatch(/^<unreadable: /u);
    const stale = await other.pendingSince(new Date("2999-01-01T00:00:00.000Z"));
    expect(stale).toMatchObject({ count: 1, oldest: marked });
    expect(await it.settle(EXECUTED, other)).toBe(true);
    expect(it.rows()[0]?.status).toBe(OutboundCallStatus.Completed);
  });

  it("the look at the pending calls opens the oldest, and names none when there is none", async () => {
    const { calls, settle } = await pending();
    const later = new Date("2999-01-01T00:00:00.000Z");

    expect(await calls.pendingSince(later)).toMatchObject({
      count: 1,
      oldest: { request: REQUEST },
    });
    await settle(EXECUTED);
    expect(await calls.pendingSince(later)).toEqual({ count: 0 });
  });
});

describe("#1763: what a seal is bound to", () => {
  it.each([
    ["another tree", { rootExecutionId: "execution-2" }],
    ["another call's name", { name: "refund" }],
    ["another tenant", { tenantId: "acme" }],
    ["another step's idempotency key", { idempotencyKey: "execution-1:charge-action:9:charge" }],
  ])("a row moved to %s does not open", async (_, change) => {
    const { calls, key, tampered } = await completed();
    tampered(() => change);

    expect((await refusalOf(calls.findByKey(key))).reason).toBe(UnsealReason.KeyLost);
  });

  it("a request put in the result's place does not open", async () => {
    const { calls, key, tampered } = await completed();
    tampered(({ request }) => ({ result: request }));

    const error = await refusalOf(calls.findByKey(key));
    expect(error.cause).toMatchObject({ fields: "result" });
  });

  it.each([
    ["no data", {}, UnsealReason.Malformed],
    ["data that is no text", { d: 7 }, UnsealReason.Malformed],
    ["no bytes", { d: "" }, UnsealReason.KeyLost],
    ["bytes too few for an iv and a tag", { d: "AAAAAAAA" }, UnsealReason.KeyLost],
    ["other bytes", { d: Buffer.alloc(64).toString("base64") }, UnsealReason.KeyLost],
  ])("an envelope with %s is refused (%#)", async (_, envelope, reason) => {
    const { calls, key, tampered } = await completed();
    tampered(() => ({ request: JSON.stringify({ "$agboss-sealed": 1, ...envelope }) }));

    expect((await refusalOf(calls.findByKey(key))).reason).toBe(reason);
  });

  it("a call under a business key that another execution recorded is completed bound to that execution's tree", async () => {
    const it = world();
    const recorder = businessKeyOf(await leaseOf(it, "execution-1"));
    const finisher = businessKeyOf(await leaseOf(it, "execution-2"));
    const calls = it.sealing();
    await calls.saveIfAbsent(recorder, intentOf(recorder, { request: REQUEST }));

    expect(await calls.markCompleted(finisher, "owner-1", RESULT, null)).toBe(true);
    expect((await treeOf(calls))[0]).toMatchObject({ request: REQUEST, result: RESULT });
  });

  it("#1868: of a step's several rows, an attempt's end is bound to the tree of the row it owns", async () => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    const calls = it.sealing();
    await calls.saveIfAbsent(key, intentOf(key, { request: REQUEST }));
    // a store of 0.1.3 with a row of another lease, recorded under another tree, that decides
    const find = it.store.findByKey.bind(it.store);
    const reads = vi.spyOn(it.store, "findByKey").mockImplementation(async (one) => {
      const own = await find(one);
      return own === undefined ? own : { ...own, rootExecutionId: "execution-9" };
    });

    expect(await calls.markCompleted(key, "owner-1", RESULT, null)).toBe(true);

    reads.mockRestore();
    expect(await calls.findByKey(key)).toMatchObject({ request: REQUEST, result: RESULT });
    expect(await calls.findByKeyAndAttemptOwner(key, "owner-1")).toMatchObject({ result: RESULT });
    expect(await calls.findByKeyAndAttemptOwner(key, "owner-2")).toBeUndefined();
  });
});

describe("#1763: the rest is the store's own", () => {
  it("a completion of no recorded call, or of an attempt another owner has, changes nothing", async () => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    const calls = it.sealing();

    expect(await calls.markCompleted(key, "owner-1", RESULT, null)).toBe(false);
    await calls.saveIfAbsent(key, intentOf(key, { request: REQUEST }));
    expect(await calls.markCompleted(key, "owner-2", RESULT, null)).toBe(false);
    expect((await calls.findByKey(key))?.status).toBe(OutboundCallStatus.Pending);
  });

  it("an erasure and a second bound find the store behind it", () => {
    const { store, sealing } = world();

    expect(targetOf(sealing())).toBe(store);
  });
});
