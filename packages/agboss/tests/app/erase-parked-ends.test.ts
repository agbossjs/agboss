/**
 * #1863, taken over from the review: the end of a parked tree that goes on after the request — the instance closes while its undo
 * is under way, the undo ends after the data is gone — and an unpause that races it.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EraseStatus } from "../../src/app/erase-types.js";
import { executionControlOf } from "../../src/app/execution-control.js";
import { ExecutionRecordRepository } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { skipErasureWaits } from "../helpers/skipped-waits.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { ANN, ends, parked, started } from "./erase-parked.fixture.js";
import {
  hangRefunds,
  ParkedOrderApplication,
  ParkedOrderSqliteApplication,
  refunds,
  resetRefunds,
} from "./fixtures/erase-parked.workflow.js";
import { settle } from "./fixtures/fence-takeover.js";
import { letAllGo, resetFencedEffect } from "./fixtures/fenced-effect.workflow.js";

const file = sqliteFilePerTest();
beforeEach(() => {
  resetFencedEffect();
  resetRefunds();
});
afterEach(() => {
  letAllGo();
  vi.restoreAllMocks();
});

const begun = () =>
  vi.waitFor(() => {
    expect(refunds.begun).toHaveLength(1);
  });

/** How many rows of each table name the person or the order. */
function named(): Readonly<Record<string, number>> {
  const database = new DatabaseSync(file.path);
  try {
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    const found: Record<string, number> = {};
    for (const { name } of tables) {
      const rows = database.prepare(`SELECT * FROM "${String(name)}"`).all();
      const texts = rows.map((row) =>
        Object.values(row)
          .map((value) =>
            value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value),
          )
          .join("|"),
      );
      const hits = texts.filter((text) => /ann|o-1/.test(text)).length;
      if (hits > 0) found[String(name)] = hits;
    }
    return found;
  } finally {
    database.close();
  }
}

describe("an instance that closes while the undo is under way", () => {
  it.each(["an erasure", "app.cancel"])(
    "%s: the next instance does not send the refund again",
    async (how) => {
      skipErasureWaits();
      const first = await started(ParkedOrderSqliteApplication);
      await parked(first, "o-1");
      const letGo = hangRefunds();
      if (how === "app.cancel") first.cancel("t-o-1", ANN).catch(() => undefined);
      else await first.eraseData(ANN, { undoDrainTimeout: seconds(1) });
      await begun();
      const closing = first.close();
      letGo();
      await closing;
      // the first process is gone: a lease it left runs out
      const database = new DatabaseSync(file.path);
      database.prepare("UPDATE execution_leases SET expires_at = 1 WHERE released = 0").run();
      database.close();

      const second = await started(ParkedOrderSqliteApplication);
      try {
        const records = second.resolve(ExecutionRecordRepository);
        await vi.waitFor(async () => {
          const [record] = await records.lastTurns("default", "t-o-1", 1);
          expect(["cancelled", undefined]).toContain(record?.status);
        });
        const report = await second.eraseData(ANN);
        expect(report).toMatchObject({ status: EraseStatus.Completed, unfinishedUndo: [] });
      } finally {
        await second.close();
      }
      expect(refunds.begun).toEqual(["payment-o-1"]);
      expect(refunds.sent).toEqual(["payment-o-1"]);
    },
  );
});

describe("an undo that was given up and ends after the data is gone", () => {
  it("writes no row that names the person or the order", async () => {
    skipErasureWaits();
    const app = await started(ParkedOrderSqliteApplication);
    await parked(app, "o-1");
    const letGo = hangRefunds();
    const report = await app.eraseData(ANN, { abandonUndo: true, undoDrainTimeout: seconds(1) });
    expect(report.status).toBe(EraseStatus.Completed);
    const before = named();

    letGo();
    await vi.waitFor(() => {
      expect(refunds.sent).toEqual(["payment-o-1"]);
    });
    // the end goes on to its last write on the open database: a closed one would refuse it for another reason
    await settle();
    expect(named()).toEqual(before);
    await app.close();
    expect(named()).toEqual(before);
  });
});

describe("an unpause that races the end", () => {
  const TURNS = Array.from({ length: 24 }, (_, turn) => turn);
  const ticks = async (count: number): Promise<void> => {
    for (let tick = 0; tick < count; tick += 1)
      await new Promise((resolve) => setImmediate(resolve));
  };

  testWith(ParkedOrderApplication, { instances: 2 })(
    "is one refund and no more steps, or none and an answer, in every order",
    async ({ apps, clock }) => {
      const [first, last] = await ends(apps);
      const outcomes = new Set<string>();
      for (const turn of TURNS) {
        const order = `r-${String(turn)}`;
        const root = await parked(first, order);
        const isLiftLate = turn % 2 === 0;
        const late = Math.floor(turn / 2);
        const lift = async () => {
          await ticks(isLiftLate ? late : 0);
          return (turn % 4 < 2 ? first : last).unpause(`t-${order}`, ANN);
        };
        const end = async () => {
          await ticks(isLiftLate ? 0 : late);
          return executionControlOf(last)?.cancelExecution({
            ...{ tenantId: "default", rootExecutionId: root, threadId: `t-${order}`, ...ANN },
          });
        };
        const state = { isOver: false };
        const both = Promise.allSettled([lift(), end()]).then(() => {
          state.isOver = true;
        });
        for (let step = 0; step < 60 && !state.isOver; step += 1) {
          await settle();
          await clock.advance(seconds(1));
        }
        await both;
        await settle();

        const [record] = await first
          .resolve(ExecutionRecordRepository)
          .lastTurns("default", `t-${order}`, 1);
        const sent = refunds.sent.filter((id) => id === `payment-${order}`).length;
        const outcome = `${String(record?.status)}, ${String(sent)} refund(s)`;
        expect(["cancelled, 1 refund(s)", "answered, 0 refund(s)"]).toContain(outcome);
        outcomes.add(outcome);
      }
      // both orders were met: the race was one
      expect(outcomes.size).toBe(2);
    },
  );
});
