/**
 * #1863: an erasure ends a tree that an operator's `app.pause` parked itself, as `app.cancel` does, and does not leave it to the
 * recovery sweep, which looks every 30 s: `abandonUndo` gives up an undo that was tried and did not end in time, never one
 * that nobody started. An undo that hangs holds neither the request nor the other trees.
 */
import { afterEach, beforeEach, describe, expect } from "vitest";
import { EraseStatus } from "../../src/app/erase-types.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { ExecutionRecordRepository } from "../../src/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  ParkedOrderApplication,
  ParkedOrderSqliteApplication,
  ParkedOrderStart,
  refunds,
  resetRefunds,
} from "./fixtures/erase-parked.workflow.js";
import {
  frozenRuns,
  gates,
  letAllGo,
  resetFencedEffect,
} from "./fixtures/fenced-effect.workflow.js";
import { settle } from "./fixtures/fence-takeover.js";

sqliteFilePerTest();
beforeEach(() => {
  resetFencedEffect();
  resetRefunds();
});
afterEach(letAllGo);

const ANN = { ownerId: "ann" } as const;
/** Well below the 30 s between two looks of the sweep: whoever waits for it gives the undo up. */
const WAIT = seconds(5);
const ABANDON = { abandonUndo: true, undoDrainTimeout: WAIT };

/** An order of Ann's that was paid for and parked before it shipped: at rest, the refund open. */
async function parked(app: TestApp, order: string): Promise<string> {
  gates.before = 1;
  const frozen = gates.frozen.length;
  const call = execute(app, ParkedOrderStart, { text: order }, { threadId: `t-${order}`, ...ANN });
  call.catch(() => undefined);
  await frozenRuns(frozen + 1);
  await app.pause(`t-${order}`, { mode: InterruptMode.Immediate, ...ANN });
  letAllGo();
  const rested = await call;
  expect(rested).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });
  return rested.executionId;
}

/** `work` while the clock goes on by up to `time`, second by second. */
async function during<T>(clock: VirtualClock, time: Milliseconds, work: Promise<T>): Promise<T> {
  let isOver = false;
  const over = () => {
    isOver = true;
  };
  work.then(over, over);
  await settle();
  for (let at = 0; at < time && !isOver; at += seconds(1)) {
    await clock.advance(seconds(1));
    await settle();
  }
  expect(isOver, "the request waits longer than it was given").toBe(true);
  return work;
}

const recordsOf = (app: TestApp, order: string) =>
  app.resolve(ExecutionRecordRepository).lastTurns("default", `t-${order}`, 5);

describe.each([
  ["in memory", ParkedOrderApplication],
  ["on SQLite", ParkedOrderSqliteApplication],
] as const)("an erasure of a parked tree, %s", (_store, application) => {
  describe.each([1, 2])("with %i instance(s)", (instances) => {
    const test = testWith(application, { instances });

    test("sends the refund once, before the data goes", async ({ apps, clock }) => {
      for (const app of apps) await app.ready();
      const [first, last] = [apps[0]!, apps.at(-1)!];
      await parked(first, "o-1");

      const report = await during(clock, seconds(10), last.eraseData(ANN, ABANDON));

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
      expect(refunds.shipped).toEqual([]);
    });

    test("gives up a refund that hangs, by name, and writes nothing back when it ends", async ({
      apps,
      clock,
    }) => {
      for (const app of apps) await app.ready();
      const [first, last] = [apps[0]!, apps.at(-1)!];
      const root = await parked(first, "o-1");
      let letGo = (): void => undefined;
      refunds.hang = new Promise((resolve) => {
        letGo = resolve;
      });

      const report = await during(clock, seconds(10), last.eraseData(ANN, ABANDON));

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
      for (const app of apps) await app.ready();
      const [first, last] = [apps[0]!, apps.at(-1)!];
      const root = await parked(first, "o-1");
      let letGo = (): void => undefined;
      refunds.hang = new Promise((resolve) => {
        letGo = resolve;
      });
      const wait = { undoDrainTimeout: WAIT };

      const blocked = await during(clock, seconds(10), last.eraseData(ANN, wait));
      expect(blocked).toMatchObject({ status: EraseStatus.BlockedByUndo, unfinishedUndo: [root] });
      expect(await recordsOf(first, "o-1")).toHaveLength(1);

      letGo();
      await settle();
      const done = await during(clock, seconds(10), last.eraseData(ANN, wait));
      expect(done).toMatchObject({ status: EraseStatus.Completed, unfinishedUndo: [] });
      expect(refunds.sent).toEqual(["payment-o-1"]);
    });

    test("one refund that hangs holds no other tree's", async ({ apps, clock }) => {
      for (const app of apps) await app.ready();
      const [first, last] = [apps[0]!, apps.at(-1)!];
      await parked(first, "o-1");
      await parked(first, "o-2");
      refunds.hang = new Promise(() => undefined);

      const report = await during(clock, seconds(12), last.eraseData(ANN, ABANDON));

      expect([...refunds.begun].sort()).toEqual(["payment-o-1", "payment-o-2"]);
      expect(report.unfinishedUndo).toHaveLength(2);
      expect(report.trees.cancelled).toBe(2);
    });
  });
});
