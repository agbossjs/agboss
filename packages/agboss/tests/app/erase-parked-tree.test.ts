/**
 * #1863: an erasure ends a tree that an operator's `app.pause` parked itself, as `app.cancel` does, and does not leave it to the
 * recovery sweep, which looks every 30 s: `abandonUndo` gives up an undo that was tried and did not end in time, never one
 * that nobody started. An undo that hangs holds neither the request nor the other trees.
 */
import { afterEach, beforeEach, describe, expect } from "vitest";
import { EraseStatus } from "../../src/app/erase-types.js";
import { ExecutionRecordRepository } from "../../src/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  ParkedOrderApplication,
  ParkedOrderSqliteApplication,
  hangRefunds,
  refunds,
  resetRefunds,
} from "./fixtures/erase-parked.workflow.js";
import {
  frozenRuns,
  gates,
  letAllGo,
  resetFencedEffect,
} from "./fixtures/fenced-effect.workflow.js";
import { ANN, ends, parked } from "./erase-parked.fixture.js";
import { settle } from "./fixtures/fence-takeover.js";

sqliteFilePerTest();
beforeEach(() => {
  resetFencedEffect();
  resetRefunds();
});
afterEach(letAllGo);

/** Well below the 30 s between two looks of the sweep: whoever waits for it gives the undo up. */
const WAIT = seconds(5);
const ABANDON = { abandonUndo: true, undoDrainTimeout: WAIT };
/** The most a request takes that completes: its drain, given up long before a look, and the lease its trees' holders have. */
const DONE = seconds(40);

/** `work` while the clock goes on by up to `time`, second by second. */
async function during<T>(clock: VirtualClock, time: Milliseconds, work: Promise<T>): Promise<T> {
  const state = { isOver: false };
  const over = () => {
    state.isOver = true;
  };
  work.then(over, over);
  await settle();
  for (let at = 0; at < time && !state.isOver; at += seconds(1)) {
    await clock.advance(seconds(1));
    await settle();
  }
  expect(state.isOver, "the request waits longer than it was given").toBe(true);
  return work;
}

const recordsOf = (app: TestApp, order: string) =>
  app.resolve(ExecutionRecordRepository).lastTurns("default", `t-${order}`, 5);

describe.each([
  ["in memory", ParkedOrderApplication],
  ["on SQLite", ParkedOrderSqliteApplication],
] as const)("an erasure of a parked tree, %s", (_store, application) => {
  describe.each([1, 2])("with %i instance(s)", (instances) => {
    const test = testWith(application, { storage: "listed", instances });

    test("sends the refund once, before the data goes", async ({ apps, clock }) => {
      const [first, last] = await ends(apps);
      await parked(first, "o-1");
      // the step in flight at the pause ended with it
      const shipped = [...refunds.shipped];

      const report = await during(clock, DONE, last.eraseData(ANN, ABANDON));

      expect(refunds.sent).toEqual(["payment-o-1"]);
      expect(report).toMatchObject({
        status: EraseStatus.Completed,
        trees: { total: 1, cancelled: 1 },
        unfinishedUndo: [],
      });
      expect(await recordsOf(first, "o-1")).toEqual([]);
      await clock.advance(seconds(65));
      await settle();
      expect(refunds.begun).toEqual(["payment-o-1"]);
      expect(refunds.shipped).toEqual(shipped);
    });

    test("gives up a refund that hangs, by name, and writes nothing back when it ends", async ({
      apps,
      clock,
    }) => {
      const [first, last] = await ends(apps);
      const root = await parked(first, "o-1");
      const letGo = hangRefunds();

      const report = await during(clock, DONE, last.eraseData(ANN, ABANDON));

      expect(refunds.begun).toEqual(["payment-o-1"]);
      expect(report).toMatchObject({
        status: EraseStatus.Completed,
        trees: { total: 1, cancelled: 1 },
        unfinishedUndo: [root],
      });
      letGo();
      await clock.advance(seconds(65));
      await settle();
      expect(refunds.begun).toEqual(["payment-o-1"]);
      expect(await recordsOf(first, "o-1")).toEqual([]);
    });

    test("without abandonUndo a refund that hangs keeps the request, and a later one finds it over", async ({
      apps,
      clock,
    }) => {
      const [first, last] = await ends(apps);
      const root = await parked(first, "o-1");
      const letGo = hangRefunds();
      const wait = { undoDrainTimeout: WAIT };

      const blocked = await during(clock, seconds(10), last.eraseData(ANN, wait));
      expect(blocked).toMatchObject({ status: EraseStatus.BlockedByUndo, unfinishedUndo: [root] });
      expect(await recordsOf(first, "o-1")).toHaveLength(1);

      letGo();
      await settle();
      const done = await during(clock, DONE, last.eraseData(ANN, wait));
      expect(done).toMatchObject({ status: EraseStatus.Completed, unfinishedUndo: [] });
      expect(refunds.sent).toEqual(["payment-o-1"]);
    });

    test("a refund that fails was tried: the request goes on without abandonUndo", async ({
      apps,
      clock,
    }) => {
      const [first, last] = await ends(apps);
      await parked(first, "o-1");
      refunds.failWith = new Error("the bank refused");

      const report = await during(clock, DONE, last.eraseData(ANN, { undoDrainTimeout: WAIT }));

      expect(refunds.begun.length).toBeGreaterThan(0);
      expect(refunds.sent).toEqual([]);
      expect(report).toMatchObject({
        status: EraseStatus.Completed,
        trees: { total: 1, cancelled: 1 },
        unfinishedUndo: [],
      });
    });

    test("one refund that hangs holds no other tree's", async ({ apps, clock }) => {
      const [first, last] = await ends(apps);
      await parked(first, "o-1");
      await parked(first, "o-2");
      const letGo = hangRefunds();

      const report = await during(clock, DONE, last.eraseData(ANN, ABANDON));

      expect([...refunds.begun].sort()).toEqual(["payment-o-1", "payment-o-2"]);
      expect(report.unfinishedUndo).toHaveLength(2);
      expect(report.trees.cancelled).toBe(2);
      letGo();
    });
  });
});
