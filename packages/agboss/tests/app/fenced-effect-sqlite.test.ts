import { ExecutionError } from "../../src/core/error-families/run-errors.js";
/**
 * #500 AC1, AC2 on SQLite — the order charged through `SqliteFencedEffectRepository` on one file
 * shared by two instances (each its own connection): a crash before the checkpoint charges once,
 * and a zombie that reaches its effect before the new holder wrote is refused — its row never
 * written. A unit runner gives the SQLite store its held lease too.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ExecutionLeaseLostError,
  FencedEffectRepository,
  IdempotencyRunStatus,
  SqliteFencedEffectRepository,
} from "../../src/index.js";
import { provide } from "../../src/components/injection.js";
import { DATABASE_SETTINGS } from "../../src/storage/settings.js";
import { testUnit, testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  ends,
  resetRecovery,
  seen as recovery,
} from "../infrastructure/fixtures/recovery.workflow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  chargesIn,
  SqliteChargeOrderAction,
  SqliteChargeWorkflowStart,
  SqliteFencedEffectApplication,
} from "../infrastructure/sqlite/fixtures/sqlite-fenced-effect.workflow.js";
import { instance, rejectionOf, settle } from "./fixtures/fence-takeover.js";
import {
  book,
  frozenRuns,
  gates,
  letAllGo,
  resetFencedEffect,
} from "./fixtures/fenced-effect.workflow.js";
import { passLive } from "../helpers/live-time.js";

const file = sqliteFilePerTest();
const two = testWith(SqliteFencedEffectApplication, { storage: "listed", instances: 2 });

beforeEach(() => {
  resetFencedEffect();
  resetRecovery();
});

afterEach(() => {
  letAllGo();
});

/** The charge rows of the test's file, read on a connection of its own. */
function charges(): readonly string[] {
  const database = new DatabaseSync(file.path);
  try {
    return chargesIn(database);
  } finally {
    database.close();
  }
}

// 0.15 s a case alone, 4.4-6.3 s in a loaded run (3 workers, two busy loops) against vitest's 5 s default (#1219): the bound says "not hung"
// (each test takes it: vitest keeps a suite's limit from the tests of `testWith`)
const NOT_HUNG = { timeout: 60_000 };

describe("#500 AC1, AC2: the fenced effect on one SQLite file, two instances", () => {
  two(
    "AC1: a crash before the checkpoint charges once on the file and the replay gets the first receipt",
    NOT_HUNG,
    async ({ apps, clock, leases }) => {
      gates.after = 1;
      const [a, b] = [instance(apps, 0), instance(apps, 1)];
      await a.ready();
      await b.ready();
      const call = execute(a, SqliteChargeWorkflowStart, { text: "order-7" });
      call.catch(() => undefined);
      await frozenRuns(1);
      leases.freeze(a);
      await clock.advance(seconds(31));
      // the new holder is live: its renewals reach the store in time (#534)
      await passLive(clock, seconds(31));
      const [end] = await ends(1);

      expect(end?.output).toEqual({ chargeId: "charge-order-7-1" });
      expect(charges()).toEqual(["charge-order-7-1"]);
      expect(book.runs).toEqual([
        { token: 1, status: IdempotencyRunStatus.Ran },
        { token: 2, status: IdempotencyRunStatus.Replayed },
      ]);

      letAllGo();
      leases.thaw(a);
      await settle();
      expect(await rejectionOf(call)).toBeInstanceOf(ExecutionLeaseLostError);
      expect(charges()).toHaveLength(1);
    },
  );

  two(
    "AC2: the zombie arriving before the new holder writes is refused: nothing on the file, no receipt",
    NOT_HUNG,
    async ({ apps, clock, leases }) => {
      gates.before = 2;
      const [a, b] = [instance(apps, 0), instance(apps, 1)];
      await a.ready();
      await b.ready();
      const call = execute(a, SqliteChargeWorkflowStart, { text: "order-7" });
      call.catch(() => undefined);
      await frozenRuns(1);
      leases.freeze(a);
      await clock.advance(seconds(31));
      // the new holder is live: its renewals reach the store in time (#534)
      await passLive(clock, seconds(31));
      await frozenRuns(2);
      const [zombie, holder] = gates.frozen.splice(0);

      zombie?.();
      await settle();
      leases.thaw(a);
      const error = await rejectionOf(call);
      const afterZombie = charges();
      holder?.();
      const [end] = await ends(1);

      expect(error).toBeInstanceOf(ExecutionError.Fenced);
      expect(error).toMatchObject({ token: 1, observedToken: 2 });
      expect(afterZombie).toEqual([]);
      expect(charges()).toEqual(["charge-order-7-2"]);
      expect(end?.output).toEqual({ chargeId: "charge-order-7-2" });
      expect(recovery.errors).toEqual([]);
    },
  );
});

describe("#500: a unit runner's SQLite fenced effect", () => {
  const order = { message: { text: "order-1" } } as never;
  // #890: the action injects FencedEffects — the SQLite store is the one the test lists; its file is
  // the database storage's settings, which a unit gives as a value (#1324b)
  const onFile = {
    services: [
      SqliteFencedEffectRepository,
      provide(DATABASE_SETTINGS, { kind: "sqlite", path: ":memory:" }),
    ],
  };

  it("runs on the runner's held lease, then replays the receipt on the same step", async () => {
    const run = testUnit(SqliteChargeOrderAction, onFile);

    const first = await run(order);
    const second = await run(order);

    expect(first.output).toEqual({ chargeId: "charge-order-1-1" });
    expect(second.output).toEqual(first.output);
    expect(book.runs.map((each) => each.status)).toEqual([
      IdempotencyRunStatus.Ran,
      IdempotencyRunStatus.Replayed,
    ]);
  });

  it("runs under the fence option's token; a lost lease is refused", async () => {
    const third = await testUnit(SqliteChargeOrderAction, { ...onFile, fence: { token: 3 } })(
      order,
    );
    const lost = testUnit(SqliteChargeOrderAction, { ...onFile, fence: { isLost: true } })(order);

    expect(third.output).toEqual({ chargeId: "charge-order-1-3" });
    await expect(lost).rejects.toBeInstanceOf(ExecutionError.Fenced);
  });
});
