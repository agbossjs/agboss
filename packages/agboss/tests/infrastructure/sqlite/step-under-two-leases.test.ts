/**
 * #1868: rows of 0.1.3, where each lease a step ran under kept one of its own. They are found by the step, an answered one
 * decides, a change goes to the row its attempt owns, and the look reads an index.
 */
import { afterEach, describe, expect, it } from "vitest";
import { EffectErasedError } from "../../../src/core/erasure-errors.js";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import type { ExecutionLease } from "../../../src/infrastructure/execution-lease.repository.js";
import type { EffectKey } from "../../../src/infrastructure/fenced-effect.repository.js";
import { callOfStep } from "../../../src/infrastructure/step-rows.js";
import { OutboundCallStatus } from "../../../src/infrastructure/outbound-call.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteFencedEffectRepository } from "../../../src/infrastructure/sqlite/sqlite-fenced-effect.repository.js";
import { SqliteOutboundCallRepository } from "../../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { effectKeyForTesting } from "../../../src/testing/contracts/effect-key.js";
import { keyOf, leaseOf } from "../../../src/testing/contracts/fenced-effect-data.js";
import { intentOf } from "../../../src/testing/contracts/outbound-call-data.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const UNDO = "execution-3:charge-action:1:compensation";
const closing: (() => void)[] = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
});

/** The stores of one file, and the undo's key under the leases of a child, its root and a third execution. */
async function stores() {
  const clock = new VirtualClock();
  const connection = connectionTo(temporarySqlitePath());
  closing.push(() => {
    connection.database.close();
  });
  const application = applicationContextOf({
    ...{ name: "two-leases", version: "1.0.0", instanceId: "instance-1" },
    ...{ startedAt: clock.now(), profiles: ["test"] },
  });
  const leases = new SqliteExecutionLeaseRepository(connection, storeClockOf(clock), application);
  const calls = new SqliteOutboundCallRepository(connection, storeClockOf(clock));
  const effects = new SqliteFencedEffectRepository(connection, storeClockOf(clock));
  const undoUnder = (lease: ExecutionLease): EffectKey =>
    effectKeyForTesting(keyOf(lease, "refund", UNDO), { isCompensation: true });
  const child = undoUnder(await leaseOf({ leases }, "execution-2"));
  const root = undoUnder(await leaseOf({ leases }, "execution-1"));
  const third = undoUnder(await leaseOf({ leases }, "execution-9"));
  const { database } = connection;
  /** The row `key`'s lease kept as 0.1.3 did: recorded as another step's, then named as this one. */
  const kept = async (key: EffectKey, owner: string): Promise<void> => {
    const alone = effectKeyForTesting(key, { idempotencyKey: `${UNDO}-${owner}` });
    expect(await calls.saveIfAbsent(alone, intentOf(alone, { attemptOwner: owner }))).toBe(true);
    database
      .prepare("UPDATE outbound_calls SET idempotency_key = ? WHERE idempotency_key = ?")
      .run(UNDO, alone.idempotencyKey);
  };
  const rows = () =>
    database
      .prepare(
        "SELECT scope_key, status, json_extract(record, '$.attemptOwner') AS owner, json_extract(record, '$.result') AS result FROM outbound_calls ORDER BY seq",
      )
      .all()
      .map((row) => Object.values(row));
  return { calls, effects, database, child, root, third, kept, rows };
}

describe("the calls 0.1.3 kept, one for each lease", () => {
  it("both pending: the caller's own first, the other one named with its lease", async () => {
    const { calls, child, root, third, kept } = await stores();
    await kept(child, "by-child");
    await kept(root, "by-root");

    const other = { tenantId: "default", leaseExecutionId: "execution-2", token: 1 };
    expect(await calls.findByKey(root)).toMatchObject({
      attemptOwner: "by-root",
      otherAttempts: [{ ...other, attemptOwner: "by-child" }],
    });
    // to a holder that wrote neither, the first recorded is the call
    expect(await calls.findByKey(third)).toMatchObject({
      attemptOwner: "by-child",
      otherAttempts: [{ leaseExecutionId: "execution-1", attemptOwner: "by-root" }],
    });
    expect(await calls.findByKeyAndAttemptOwner(third, "by-root")).toMatchObject({
      attemptOwner: "by-root",
    });
    expect(await calls.saveIfAbsent(third, intentOf(third))).toBe(false);
  });

  it("an attempt ends in its own row, and the answer decides for every lease", async () => {
    const { calls, child, root, third, kept, rows } = await stores();
    await kept(child, "by-child");
    await kept(root, "by-root");

    expect(await calls.markCompleted(root, "by-root", '"refunded"', null)).toBe(true);

    expect(rows()).toEqual([
      ["default:execution-2", "pending", "by-child", null],
      ["default:execution-1", "completed", "by-root", '"refunded"'],
    ]);
    for (const key of [child, root, third])
      expect(await calls.findByKey(key)).toMatchObject({ result: '"refunded"' });
    // the neighbour's attempt still ends where it is kept: two answers, the first recorded decides
    expect(await calls.markCompleted(child, "by-child", '"refunded too"', null)).toBe(true);
    for (const key of [child, root, third])
      expect(await calls.findByKey(key)).toMatchObject({ result: '"refunded too"' });
  });

  it("taken over twice: the row keeps its place, only its holder changes", async () => {
    const { calls, child, root, third, rows } = await stores();
    await calls.saveIfAbsent(child, intentOf(child, { attemptOwner: "by-child" }));
    const as = (attempt: number, attemptOwner: string) => ({ attempt, attemptOwner });
    const pending = { status: OutboundCallStatus.Pending };

    expect(
      await calls.markPending(root, { ...pending, ...as(1, "by-child") }, as(2, "by-root")),
    ).toBe(true);
    expect(
      await calls.markPending(third, { ...pending, ...as(2, "by-root") }, as(3, "by-third")),
    ).toBe(true);
    expect(await calls.markCompleted(root, "by-root", '"late"', null)).toBe(false);
    expect(await calls.markCompleted(third, "by-third", '"refunded"', null)).toBe(true);

    expect(rows()).toEqual([["default:execution-2", "completed", "by-third", '"refunded"']]);
  });

  it("one of them erased: refused, whichever lease asks", async () => {
    const { calls, database, child, root, kept } = await stores();
    await kept(child, "by-child");
    await kept(root, "by-root");
    database.exec("UPDATE outbound_calls SET erased = 1 WHERE scope_key = 'default:execution-1'");

    for (const key of [child, root])
      await expect(calls.findByKey(key)).rejects.toBeInstanceOf(EffectErasedError);
  });
});

describe("which row of a step decides", () => {
  it("a failed one only when no other is left; the first recorded of two alike", async () => {
    const { calls, child, root } = await stores();
    await calls.saveIfAbsent(child, intentOf(child));
    const pending = await calls.findByKey(root);
    if (pending === undefined) throw new Error("the call was recorded");
    const failed = { ...pending, status: OutboundCallStatus.Failed, attemptOwner: "failed" };
    const again = { ...failed, attemptOwner: "failed-again" };

    expect(callOfStep(root, [failed, pending])).toBe(pending);
    expect(callOfStep(root, [failed, again])).toBe(failed);
    const none: (typeof pending)[] = [];
    expect(callOfStep(root, none)).toBeUndefined();
  });
});

describe("the results 0.1.3 kept, one for each lease", () => {
  it("the first written is replayed under any lease; an erased one refuses", async () => {
    const { effects, database, child, root, third } = await stores();
    let runs = 0;
    const work = () => ({ run: (runs += 1) });
    const alone = effectKeyForTesting(root, { idempotencyKey: "another" });
    await effects.runOnce(child, work);
    await effects.runOnce(alone, work);
    database
      .prepare("UPDATE fenced_effect_results SET idempotency_key = ? WHERE idempotency_key = ?")
      .run(UNDO, "another");

    for (const key of [child, root, third])
      expect(await effects.runOnce(key, work)).toMatchObject({ result: { run: 1 } });
    expect(runs).toBe(2);
    database.exec("UPDATE fenced_effect_results SET erased = 1 WHERE scope_key LIKE '%-1'");
    await expect(effects.runOnce(third, work)).rejects.toBeInstanceOf(EffectErasedError);
  });
});

describe("the look by the step", () => {
  it.each([
    ["outbound_calls", "AND business_key IS NULL ORDER BY seq"],
    ["fenced_effect_results", "ORDER BY erased DESC, stored_at, rowid LIMIT 1"],
  ])("%s is read through its index, never scanned", async (table, rest) => {
    const { database } = await stores();
    const plan = database
      .prepare(
        `EXPLAIN QUERY PLAN SELECT erased FROM ${table} WHERE tenant_id = ? AND idempotency_key = ? AND name = ? ${rest}`,
      )
      .all("default", UNDO, "refund")
      .map((row) => String(row.detail));

    expect(plan.join("\n")).toContain(`USING INDEX ${table}_by_owner_step`);
    expect(plan.join("\n")).not.toContain("SCAN");
  });
});
