import { afterEach, describe, expect, vi } from "vitest";
import {
  Application,
  ExecutionHistoryRepository,
  ExecutionHistoryStatus,
  SqliteExecutionTreeRepository,
  SqliteFencedEffectRepository,
  SqliteOutboundCallRepository,
} from "../../src/index.js";
import { hours, seconds } from "../../src/units/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  MovedStart,
  MovedTwiceStart,
  OWNER_WORKFLOWS,
  resetRounds,
  rounds,
  type OwnerStart,
} from "./fixtures/undo-owner.workflow.js";
import {
  HeirsStart,
  JoinStart,
  OnceStart,
  PAY_WORKFLOWS,
  reopenShop,
  shop,
  SideStart,
  timesSent,
  TwiceStart,
  type PayOrderDto,
  type PayStart,
} from "./fixtures/undone-effects.workflow.js";

/**
 * An instance that stops between the store's word and what follows it (#1621): after another execution's effect was relied on,
 * before it was, and after the undo's mark. The next instance goes on from what the store holds: never two refunds, never a
 * refund of what an execution was given.
 */

sqliteFilePerTest();
afterEach(() => {
  vi.restoreAllMocks();
  reopenShop();
  resetRounds();
});

@Application({
  name: "pay-taken-over-application",
  version: "1.0.0",
  workflows: [...PAY_WORKFLOWS, ...OWNER_WORKFLOWS],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
  storage: sqliteTestStorage(),
})
class PayTakenOverApplication {}

const pair = testWith(PayTakenOverApplication, { instances: 2, storage: "listed" });

/** An execution of an order on one of the instances, and how it ended there. */
interface Begun {
  ended?: string;
}
function begun(
  app: TestApp,
  start: PayStart | OwnerStart,
  order: Partial<PayOrderDto>,
  threadId: string,
): Begun {
  const run: Begun = {};
  const all = { orderId: "o7", first: "pay", second: "-", then: "ok", ...order };
  void execute(app, start, all, { threadId }).then(
    ({ status }) => {
      run.ended = status;
    },
    (error: unknown) => {
      run.ended = `threw ${String((error as { code?: string }).code)}`;
    },
  );
  return run;
}

async function until(clock: VirtualClock, is: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !is(); tries += 1) {
    await clock.advance(seconds(1));
    // a step that waits for another one takes real turns
    for (let turn = 0; turn < 20 && !is(); turn += 1) await new Promise(setImmediate);
  }
  if (!is()) throw new Error("it never came");
}

/** The store's method, once stopped for good at the moment `when`: its instance never hears the answer. */
enum StopsAt {
  Before = "before the store wrote it",
  After = "after the store wrote it",
}
type Method = "relyOn" | "markUndoBegun" | "saveIfAbsentInTree";
function stoppedOnce(
  store: { readonly prototype: object },
  method: Method,
  at: StopsAt,
  isIt: (...args: unknown[]) => boolean = () => true,
): { count: number } {
  const stopped = { count: 0 };
  const methods = store.prototype as Record<Method, (...args: unknown[]) => Promise<unknown>>;
  const real = methods[method];
  vi.spyOn(methods, method).mockImplementation(async function (this: unknown, ...args) {
    if (stopped.count > 0 || !isIt(...args)) return real.apply(this, args);
    stopped.count += 1;
    if (at === StopsAt.After) await real.apply(this, args);
    return new Promise<never>(() => undefined);
  });
  return stopped;
}

async function stop(app: TestApp, clock: VirtualClock): Promise<void> {
  const closed = app.close({ timeout: seconds(2) });
  await clock.advance(seconds(2));
  await closed;
}

const both = async (apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> => {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("two instances");
  await first.ready();
  await second.ready();
  return [first, second];
};

/** What the steps were refused; the stopped instance's own call, which only hears that its lease is lost, is none of it. */
const refused = (): readonly string[] =>
  shop.refused.filter((one) => !one.endsWith(" execution.lease-lost"));

const STORES = [
  ["pay", SqliteOutboundCallRepository],
  ["write", SqliteFencedEffectRepository],
] as const;

describe("another execution stops while it is given the payment", () => {
  for (const [word, store] of STORES) {
    pair(
      `${word}: after the store wrote that it relies on it: the payment stays`,
      async ({ apps, clock }) => {
        const [first, second] = await both(apps);
        const a = begun(first, OnceStart, { first: word, then: "waits" }, "t-a");
        await until(clock, () => shop.waiting.size === 1);
        const stopped = stoppedOnce(store, "relyOn", StopsAt.After);
        begun(second, OnceStart, { first: word }, "t-b");
        await until(clock, () => stopped.count === 1);
        await stop(second, clock);
        shop.waiting.get("execution-1")?.();
        await until(clock, () => a.ended !== undefined);

        expect(timesSent("refund")).toBe(0);
        const held = (await first.listHeld()).items.filter(({ threadId }) => threadId === "t-a");
        expect(held).toMatchObject([
          {
            unknownEffects: [
              { mixed: { reliedOn: [{ name: "charge", executionIds: ["execution-2"] }] } },
            ],
          },
        ]);
        // the next instance goes on with what this one was promised
        await until(clock, () => shop.given.length === 2);
        expect(shop.given[1]).toBe(`execution-2 pay-first-action ${word} replayed`);
        expect(refused()).toEqual([]);
        expect(timesSent("charge:")).toBe(1);
      },
    );

    pair(
      `${word}: before the store wrote it: refunded once, and the other is given nothing`,
      async ({ apps, clock }) => {
        const [first, second] = await both(apps);
        const a = begun(first, OnceStart, { first: word, then: "waits" }, "t-a");
        await until(clock, () => shop.waiting.size === 1);
        const stopped = stoppedOnce(store, "relyOn", StopsAt.Before);
        begun(second, OnceStart, { first: word }, "t-b");
        await until(clock, () => stopped.count === 1);
        await stop(second, clock);
        shop.waiting.get("execution-1")?.();
        await until(clock, () => a.ended !== undefined);
        expect(timesSent("refund")).toBe(1);

        await until(clock, () => refused().length > 0);
        expect(shop.given).toHaveLength(1);
        expect(new Set(refused())).toEqual(
          new Set([`execution-2 pay-first-action ${word} idempotency.effect-undone`]),
        );
        expect(timesSent("charge:")).toBe(1);
        expect(timesSent("refund")).toBe(1);
        expect((await first.listHeld()).items).toEqual([]);
      },
    );
  }
});

describe("the paying step failed, and the instance stops while the next one is given its payment", () => {
  for (const [word, store] of STORES)
    for (const at of [StopsAt.Before, StopsAt.After])
      pair(
        `${word}, ${at}, then it is cancelled: refunded once, through that step`,
        async ({ apps, clock }) => {
          const [first, second] = await both(apps);
          const stopped = stoppedOnce(store, "relyOn", at);
          const order = { first: `${word}+jam`, second: word, then: "waits" };
          begun(second, HeirsStart, order, "t-b");
          await until(clock, () => stopped.count === 1);
          await stop(second, clock);
          await until(clock, () => shop.waiting.size === 1);
          await first.cancel("t-b");
          await until(clock, () => timesSent("refund") > 0);
          for (let step = 0; step < 60; step += 1) await clock.advance(seconds(1));

          expect([timesSent("charge:"), timesSent("refund"), timesSent("void")]).toEqual([1, 1, 0]);
          expect((await first.listHeld()).items).toEqual([]);
        },
      );
});

describe("the execution stops while its undo is marked", () => {
  for (const [word, store] of STORES)
    for (const [where, start] of [
      ["the automatic undo", OnceStart],
      ["the undo on a side path", SideStart],
    ] as const)
      for (const at of [StopsAt.Before, StopsAt.After])
        pair(`${word}, ${where}, ${at}: refunded once`, async ({ apps, clock }) => {
          const [first, second] = await both(apps);
          const stopped = stoppedOnce(store, "markUndoBegun", at);
          begun(second, start, { first: word, second: word, then: "fails" }, "t-b");
          await until(clock, () => stopped.count === 1);
          expect(timesSent("refund")).toBe(0);
          await stop(second, clock);
          await until(clock, () => timesSent("refund") > 0);
          // what comes after it does not refund again
          for (let step = 0; step < 60; step += 1) await clock.advance(seconds(1));

          expect(timesSent("charge:")).toBe(1);
          expect(timesSent("refund")).toBe(1);
          expect((await first.listHeld()).items).toEqual([]);
        });
});

describe("the join of a launch stops in the undo of its branch", () => {
  const isDone = (_tree: unknown, key: unknown) => String(key).startsWith("@agboss/compensated/");
  for (const [word, store] of STORES)
    for (const [where, stopping] of [
      ["at the mark", () => stoppedOnce(store, "markUndoBegun", StopsAt.After)],
      [
        "once the undo is done, before the launch's step is kept",
        () =>
          stoppedOnce(SqliteExecutionTreeRepository, "saveIfAbsentInTree", StopsAt.After, isDone),
      ],
    ] as const)
      pair(
        `${word}, ${where}: refunded once, and the branch does not ask again`,
        async ({ apps, clock }) => {
          const [first, second] = await both(apps);
          const stopped = stopping();
          begun(second, JoinStart, { first: word, second: "waitPaid+jam" }, "t-b");
          await until(clock, () => stopped.count === 1);
          await stop(second, clock);
          await until(clock, () => timesSent("refund") > 0);
          for (let step = 0; step < 60; step += 1) await clock.advance(seconds(1));

          expect(timesSent("charge:")).toBe(1);
          expect(timesSent("refund")).toBe(1);
          // the finished branch is kept: its step never runs again after its undo began
          expect(shop.refused.filter((one) => one.includes("effect-undone"))).toEqual([]);
          expect((await first.listHeld()).items).toEqual([]);
        },
      );
});

describe("a child paid for good, a later step of it got that payment again, and the join above it fails", () => {
  const SHAPES = STORES.flatMap(([word]) => [
    [word, "a child", MovedStart] as const,
    [word, "a child's child", MovedTwiceStart] as const,
  ]);
  for (const [word, who, start] of SHAPES)
    for (const isTaken of [false, true])
      for (const then of ["ok", "all fails"])
        pair(
          `${word}, ${who}, then ${then}, ${isTaken ? "on the instance after it" : "on the instance that ran the child"}: it stays paid`,
          async ({ apps, clock }) => {
            const [first, second] = await both(apps);
            rounds.isJamHeld = isTaken;
            const run = begun(second, start, { first: word, second: word, then }, "t-b");
            await until(clock, () => rounds.held === 1 || run.ended !== undefined);
            expect(run.ended === undefined).toBe(isTaken);
            if (isTaken) {
              for (let step = 0; step < 5; step += 1) await clock.advance(seconds(1));
              rounds.isJamHeld = false;
              await stop(second, clock);
            }
            const kept = async () =>
              (
                await first.resolve(ExecutionHistoryRepository).findAllByExecutionId("execution-1")
              )[0];
            const end =
              then === "ok" ? ExecutionHistoryStatus.Finished : ExecutionHistoryStatus.Failed;
            for (let step = 0; step < 200 && (await kept())?.status !== end; step += 1)
              await clock.advance(seconds(1));
            expect((await kept())?.status).toBe(end);

            expect([timesSent("charge:"), timesSent("refund")]).toEqual([1, 0]);
            expect((await first.listHeld()).items).toEqual([]);
            expect((await kept())?.compensations).toMatchObject([
              {
                status: "skipped",
                compensated: { nodeId: "pay-second-action" },
                skipped: { otherSteps: [{ name: "charge", step: "owner-settled-action" }] },
              },
            ]);
          },
        );
});

describe("the undo that was skipped is kept", () => {
  pair(
    "an instance stops after the skip: the next one ends with the same two records",
    async ({ apps, clock }) => {
      const [first, second] = await both(apps);
      // the newest step's undo comes first: it got the payment of the first step, so it is the one that is skipped
      const isMark = (_tree: unknown, key: unknown) =>
        String(key).startsWith("@agboss/compensated/");
      const stopped = stoppedOnce(
        SqliteExecutionTreeRepository,
        "saveIfAbsentInTree",
        StopsAt.After,
        isMark,
      );
      begun(second, TwiceStart, { second: "pay", then: "fails" }, "t-b");
      await until(clock, () => stopped.count === 1);
      await stop(second, clock);
      const undos = async () =>
        (await first.resolve(ExecutionHistoryRepository).findAllByExecutionId("execution-1"))[0]
          ?.compensations ?? [];
      for (let step = 0; step < 200 && (await undos()).length === 0; step += 1)
        await clock.advance(seconds(1));

      // after a takeover they are kept in the order of the steps, not of the undos
      const ofStep = new Map((await undos()).map((undo) => [undo.compensated.nodeId, undo]));
      expect([...ofStep.values()]).toHaveLength((await undos()).length);
      expect(["pay-second-action", "pay-first-action"].map((id) => ofStep.get(id))).toMatchObject([
        {
          status: "skipped",
          compensated: { nodeId: "pay-second-action" },
          skipped: { otherSteps: [{ name: "charge", step: "pay-first-action" }], others: [] },
        },
        { status: "compensated", compensated: { nodeId: "pay-first-action" } },
      ]);
      expect(timesSent("refund")).toBe(1);
    },
  );
});
