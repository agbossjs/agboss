/**
 * #1763: an outbound call's request and result sealed at rest — what the store holds, which key opens it, what a seal
 * is bound to, what is refused, and that everything else is the store's own.
 */
import { describe, expect, it } from "vitest";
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
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { businessKeyOf, keyOf, leaseOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { intentOf } from "../../src/testing/contracts/outbound-call-data.js";
import { storeClockOf } from "../helpers/store-clock.js";

const CARD = "4111-1111-1111-1111";
const PIN = "pin-9731";
const REQUEST = JSON.stringify({ cardNumber: CARD });
const RESULT = JSON.stringify({ pin: PIN });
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

  it("a pending call has no result, sealed or read", async () => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    const calls = it.sealing();
    await calls.saveIfAbsent(key, intentOf(key, { request: REQUEST }));

    expect(await calls.findByKey(key)).not.toHaveProperty("result");
    expect(it.rows()[0]).not.toHaveProperty("result");
  });

  it("a call recorded in plain JSON before calls were sealed is read as it is, and completed sealed", async () => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    await it.store.saveIfAbsent(key, intentOf(key, { request: REQUEST }));
    const calls = it.sealing();

    expect((await calls.findByKey(key))?.request).toBe(REQUEST);
    expect(await calls.markCompleted(key, "owner-1", RESULT, null)).toBe(true);
    expect(it.rows()[0]?.result).not.toContain(PIN);
    expect(await calls.findByKey(key)).toMatchObject({ request: REQUEST, result: RESULT });
  });

  it.each(["", "null", "[1]", '"text"', "7"])("a plain text %j is no envelope", async (text) => {
    const it = world();
    const key = keyOf(await leaseOf(it));
    await it.store.saveIfAbsent(key, intentOf(key, { request: text }));

    expect((await it.sealing().findByKey(key))?.request).toBe(text);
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

    for (const read of [
      lost.findByKey(key),
      treeOf(lost),
      lost.findAllByTenantIdAndStatus({ tenantId: "default", status, limit: 10 }),
    ]) {
      const error = await refusalOf(read);
      expect(error.reason).toBe(UnsealReason.KeyLost);
      expect(error.cause).toMatchObject({ record: "outbound call record", fields: "request" });
      expect(`${error.message}${String(error.cause)}`).not.toContain(CARD);
      expect(holdReasonOf(error)).toBe(HoldReason.CheckpointUnreadable);
    }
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

describe("#1763: what a seal is bound to", () => {
  it.each([
    ["another tree", { rootExecutionId: "execution-2" }],
    ["another call's name", { name: "refund" }],
    ["another tenant", { tenantId: "acme" }],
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
