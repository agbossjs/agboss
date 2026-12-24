import { expect } from "vitest";
import {
  IdempotencyRunStatus,
  type FencedEffectWork,
} from "../../infrastructure/fenced-effect.repository.js";
import { assertAppCallOutsideRunOnce, inRunOnce } from "../../app/idempotency-scope.js";
import { IdempotencyError } from "../../core/error-families/effect-errors.js";
import type { ContractCase, ContractGroup } from "./define.js";
import {
  failing,
  keyOf,
  leaseOf,
  rejectionOf,
  writing,
  type FencedEffectBusinessRows,
  type FencedEffectTarget,
  type Receipt,
  type WriteCount,
} from "./fenced-effect-data.js";

/** The fenced-effect contract's rollback and concurrency (#500 AC3). */

/** One case of the contract, for a store of any transaction. */
type Case = ContractCase<FencedEffectTarget>;

const throwingWriteRollsBack = (): Case => ({
  name: "a throwing write rolls its business row back, its error rethrown as it is; the next call runs it",
  run: async ({ first, second }) => {
    const count: WriteCount = { runs: 0 };
    const key = keyOf(await leaseOf(first));
    const declined = new Error("the card was declined");

    const failed = await rejectionOf(
      first.effects.runOnce(key, failing(first.rows, "r1", declined)),
    );
    const after = await second.rows.committed();
    const retried = await second.effects.runOnce(key, writing(second.rows, "r2", count));

    expect(failed).toBe(declined);
    expect(after).toEqual([]);
    expect(retried).toMatchObject({
      status: IdempotencyRunStatus.Ran,
      result: { receipt: "r2" },
    });
  },
});

/** A write that inserts `row`, then calls the application inside its `runOnce`, as `app.execute` there does (#1894). */
const callingTheApplication =
  (rows: FencedEffectBusinessRows, row: string): FencedEffectWork<Receipt> =>
  () =>
    inRunOnce("charge", () => {
      const refused = (): Receipt => {
        assertAppCallOutsideRunOnce("execute");
        return { receipt: row };
      };
      const inserted = rows.insert(row);
      return inserted === undefined ? refused() : inserted.then(refused);
    });

const applicationCallRefused = (): Case => ({
  name: "a write that calls the application is refused with the same error each time, its business row rolled back",
  run: async ({ first, second }) => {
    const count: WriteCount = { runs: 0 };
    const key = keyOf(await leaseOf(first));

    const errors = [
      await rejectionOf(first.effects.runOnce(key, callingTheApplication(first.rows, "r1"))),
      await rejectionOf(first.effects.runOnce(key, callingTheApplication(first.rows, "r2"))),
    ];
    const after = await second.rows.committed();
    const next = await second.effects.runOnce(key, writing(second.rows, "r3", count));

    for (const error of errors)
      expect(error).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
    expect(after).toEqual([]);
    expect(next).toMatchObject({ status: IdempotencyRunStatus.Ran, result: { receipt: "r3" } });
  },
});

/**
 * A write that inserts `row`, and — still in the effect's transaction, before the effect commits —
 * has `reader` read the rows it sees, into `seen`. A write that may wait (a promise from the
 * insert) waits for the read's answer, so the read has taken its snapshot before the commit — not
 * merely been sent (#898: on PostgreSQL the reader's connection is not ordered with the writer's
 * `COMMIT`). A write that must be synchronous (SQLite) cannot wait: its store answers the read in
 * the call, on the one thread, before the write returns.
 */
const writingSeenBy =
  (
    rows: FencedEffectBusinessRows,
    reader: FencedEffectBusinessRows,
    row: string,
    seen: { rows: readonly string[] | undefined },
  ): FencedEffectWork<Receipt> =>
  () => {
    const receipt: Receipt = { receipt: row };
    const inserted = rows.insert(row);
    if (inserted === undefined) {
      void reader.committed().then((found) => (seen.rows = found));
      return receipt;
    }
    return inserted
      .then(() => reader.committed())
      .then((found) => {
        seen.rows = found;
        return receipt;
      });
  };

const rowSeenAfterCommit = (): Case => ({
  name: "a business row is seen by another instance only once the effect committed",
  run: async ({ first, second }) => {
    const key = keyOf(await leaseOf(first));
    const seen: { rows: readonly string[] | undefined } = { rows: undefined };

    await first.effects.runOnce(key, writingSeenBy(first.rows, second.rows, "r1", seen));
    await Promise.resolve();

    expect(seen.rows).toEqual([]);
    expect(await second.rows.committed()).toEqual(["r1"]);
  },
});

const twoInstancesOneKey = (): Case => ({
  name: "AC3: two instances call one key at once: one Ran, one Replayed, the write runs once",
  run: async ({ first, second }) => {
    const count: WriteCount = { runs: 0 };
    const key = keyOf(await leaseOf(first));

    const outcomes = await Promise.all([
      first.effects.runOnce(key, writing(first.rows, "r1", count)),
      second.effects.runOnce(key, writing(second.rows, "r2", count)),
    ]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      IdempotencyRunStatus.Ran,
      IdempotencyRunStatus.Replayed,
    ]);
    expect(new Set(outcomes.map((outcome) => outcome.result.receipt)).size).toBe(1);
    expect(count.runs).toBe(1);
  },
});

const oneInstanceJoins = (): Case => ({
  name: "AC3: two calls on one key of one instance at once: the second joins the first (Joined), the write runs once",
  run: async ({ first }) => {
    const count: WriteCount = { runs: 0 };
    const key = keyOf(await leaseOf(first));

    const outcomes = await Promise.all([
      first.effects.runOnce(key, writing(first.rows, "r1", count)),
      first.effects.runOnce(key, writing(first.rows, "r2", count)),
    ]);

    expect(outcomes).toEqual([
      { status: IdempotencyRunStatus.Ran, result: { receipt: "r1" }, token: 1 },
      { status: IdempotencyRunStatus.Joined, result: { receipt: "r1" }, token: 1 },
    ]);
    expect(count.runs).toBe(1);
  },
});

const joinedGetsError = (): Case => ({
  name: "AC3: a joined call gets the first call's error",
  run: async ({ first }) => {
    const count: WriteCount = { runs: 0 };
    const key = keyOf(await leaseOf(first));
    const declined = new Error("the card was declined");

    const errors = await Promise.all([
      rejectionOf(first.effects.runOnce(key, failing(first.rows, "r1", declined))),
      rejectionOf(first.effects.runOnce(key, writing(first.rows, "r2", count))),
    ]);

    expect(errors).toEqual([declined, declined]);
    expect(count.runs).toBe(0);
  },
});

export const rollbackCases = (): ContractGroup<FencedEffectTarget> => ({
  title: "rollback",
  cases: [throwingWriteRollsBack(), applicationCallRefused(), rowSeenAfterCommit()],
});

export const concurrencyCases = (): ContractGroup<FencedEffectTarget> => ({
  title: "concurrency",
  cases: [twoInstancesOneKey(), oneInstanceJoins(), joinedGetsError()],
});
