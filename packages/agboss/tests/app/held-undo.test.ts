/**
 * #1763 — an undo that meets a stored call it cannot read holds its tree, whoever began the undo: a cancelled tree is held
 * and listed like any other, no sweep repeats its undo while it is held, a lift or a second cancel finishes it, and
 * `app.stop` ends it — with every step it leaves undone named in the record.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { holdErrorOf } from "../../src/app/hold-reason.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { HELD_STOP_KEY } from "../../src/app/interrupt-requests.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { seconds } from "../../src/units/index.js";
import { ExecutionStatus, InterruptMode, ThreadStatus } from "../../src/index.js";
import { TestConcurrency, testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { logged, resetLogged } from "../helpers/log.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  booking,
  LateStart,
  paid,
  ParentPartStart,
  PartStart,
  ran,
  SeedStart,
  transfer,
  UndoStart,
  UnsealedCallApplication,
} from "./fixtures/unsealed-call.workflow.js";

const file = sqliteFilePerTest();
const test = testWith(UnsealedCallApplication, { storage: "listed" });
const THREAD = "t-undo";

afterEach(() => {
  paid.length = 0;
  ran.length = 0;
  booking.during = undefined;
  transfer.during = undefined;
  resetLogged();
});

const ENVELOPE = String.raw`\"d\":\"`;
const LOST = `${ENVELOPE}AAAA`;

/** The sealed texts of the stored calls changed in place, as `from` → `to`. */
function changeCalls(from: string, to: string): void {
  const database = new DatabaseSync(file.path);
  try {
    database.prepare("UPDATE outbound_calls SET record = replace(record, ?, ?)").run(from, to);
  } finally {
    database.close();
  }
}

const swept = async (clock: VirtualClock, sweeps: number): Promise<void> => {
  for (let sweep = 0; sweep < sweeps; sweep += 1) await clock.advance(SWEEP_EVERY);
};
const statusesOf = async (app: TestApp) =>
  (await app.getStatusHistory(THREAD)).map((change) => change.toStatus);
const heldIds = async (app: TestApp) =>
  (await app.listHeld()).items.map((held) => held.executionId);
const keptOf = (app: TestApp, executionId: string) =>
  app.resolve(ExecutionHistoryRepository).findByTenantIdAndExecutionId("default", executionId);
const blockedOf = async (call: Promise<unknown>): Promise<Error> => {
  const error: unknown = await call.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ExecutionError.HoldUndoBlocked);
  return error as Error;
};

/** A tree at rest after its booking, whose undo needs a payment no key opens; its execution id. */
async function booked(app: TestApp): Promise<string> {
  await execute(app, SeedStart, { text: "order 42" });
  changeCalls(ENVELOPE, LOST);
  booking.during = () => app.pause(THREAD, { mode: InterruptMode.AfterStep });
  const paused = await execute(app, UndoStart, { text: "order 42" }, { threadId: THREAD });
  expect(paused.status).toBe(ExecutionStatus.Paused);
  return paused.executionId;
}

/** What a stopped tree's record says of the booking nobody undid. */
const LEFT_BOOKED = [
  {
    compensated: { nodeId: "book-action" },
    compensator: { name: "refund-action" },
    status: "failed",
    error: { code: "execution.hold-undo-blocked" },
  },
];

describe("#1763: a cancelled tree whose undo cannot go on", () => {
  test("is held and listed, and no sweep repeats its undo", async ({ app, clock }) => {
    const executionId = await booked(app);

    const error = await blockedOf(app.cancel(THREAD));

    expect(holdErrorOf(error)).toBeDefined();
    expect(error.message).toContain(executionId);
    expect(await heldIds(app)).toEqual([executionId]);
    const statuses = await statusesOf(app);
    expect(statuses.at(-1)).toBe("held");
    await swept(clock, 40);
    expect(await statusesOf(app)).toEqual(statuses);
    expect(logged.map((line) => line.code)).not.toContain("recovery.failed");
    expect(logged.filter((line) => line.code === "execution.held")).toHaveLength(1);
    expect({ ran, paid }).toEqual({ ran: ["booked"], paid: ["primary"] });
  });

  test("cancelled again while nothing opens the call: refused again, still held", async ({
    app,
  }) => {
    const executionId = await booked(app);
    await blockedOf(app.cancel(THREAD));

    await blockedOf(app.cancel(THREAD));

    expect(await heldIds(app)).toEqual([executionId]);
    expect((await statusesOf(app)).at(-1)).toBe("held");
    const { items } = await app.cancelHeld({ executionId });
    expect(items).toMatchObject([{ outcome: "failed", code: "execution.hold-undo-blocked" }]);
  });

  for (const [what, finish] of [
    ["the hold is lifted", (app: TestApp, executionId: string) => app.liftHold({ executionId })],
    ["it is cancelled again", (app: TestApp) => app.cancel(THREAD)],
  ] as const)
    test(`the key back, ${what}: undone once, cancelled, held no more`, async ({ app, clock }) => {
      const executionId = await booked(app);
      await blockedOf(app.cancel(THREAD));
      changeCalls(LOST, ENVELOPE);

      await finish(app, executionId);
      await swept(clock, 6);
      expect((await statusesOf(app)).at(-1)).toBe("cancelled");
      expect(await heldIds(app)).toEqual([]);
    });

  test("a hold lifted while the call is still locked: held again, not lost", async ({
    app,
    clock,
  }) => {
    const executionId = await booked(app);
    await blockedOf(app.cancel(THREAD));

    await app.liftHold({ executionId });
    await swept(clock, 6);

    expect(await heldIds(app)).toEqual([executionId]);
    expect((await statusesOf(app)).at(-1)).toBe("held");
    expect({ ran, paid }).toEqual({ ran: ["booked"], paid: ["primary"] });
  });

  test("app.stop ends it although it was cancelled first: what is left undone is in the record", async ({
    app,
    clock,
  }) => {
    const executionId = await booked(app);
    await blockedOf(app.cancel(THREAD));

    expect(await app.stop(THREAD)).toEqual({ state: "stopped" });

    expect((await statusesOf(app)).at(-1)).toBe("stopped");
    expect(await heldIds(app)).toEqual([]);
    const kept = await keptOf(app, executionId);
    expect(kept).toMatchObject({ status: "stopped", compensations: LEFT_BOOKED });
    // the end is the operator's word: the key found later undoes nothing any more
    changeCalls(LOST, ENVELOPE);
    await swept(clock, 6);
    expect({ ran, paid }).toEqual({ ran: ["booked"], paid: ["primary"] });
  });

  test("a stop asked where no lease is held, or cut off after its request: the sweep ends the tree", async ({
    app,
    clock,
  }) => {
    const rootExecutionId = await booked(app);
    await blockedOf(app.cancel(THREAD));
    const tree = { tenantId: "default", rootExecutionId };

    // the request alone, as an instance of the ingress role writes it: the mark, then the keys
    await app.resolve(ExecutionLeaseRepository).requestStop(tree, InterruptMode.AfterStep);
    const value = { kind: "stop", requestedAt: "2026-01-05T09:00:00.000Z", ownerId: null };
    await app.resolve(ExecutionTreeRepository).saveIfAbsentInTree(tree, HELD_STOP_KEY, value);
    await swept(clock, 6);

    expect((await statusesOf(app)).at(-1)).toBe("stopped");
    expect(await heldIds(app)).toEqual([]);
    const kept = await keptOf(app, rootExecutionId);
    expect(kept).toMatchObject({ status: "stopped", compensations: LEFT_BOOKED });
  });

  test("cancelled while its step runs: the call resolves held, and a stop ends it", async ({
    app,
    clock,
  }) => {
    await execute(app, SeedStart, { text: "order 42" });
    changeCalls(ENVELOPE, LOST);
    booking.during = () => app.cancel(THREAD);

    const output = await execute(app, UndoStart, { text: "order 42" }, { threadId: THREAD });

    expect(output).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });
    expect(await heldIds(app)).toEqual([output.executionId]);
    await swept(clock, 6);
    expect((await statusesOf(app)).at(-1)).toBe("held");
    expect(await app.stop(THREAD)).toEqual({ state: "stopped" });
    const kept = await keptOf(app, output.executionId);
    expect(kept).toMatchObject({ status: "stopped", compensations: LEFT_BOOKED });
  });

  test("cancelled while its step runs, the key back and the hold lifted: undone once, cancelled", async ({
    app,
    clock,
  }) => {
    await execute(app, SeedStart, { text: "order 42" });
    changeCalls(ENVELOPE, LOST);
    booking.during = () => app.cancel(THREAD);
    const output = await execute(app, UndoStart, { text: "order 42" }, { threadId: THREAD });
    changeCalls(LOST, ENVELOPE);

    await app.liftHold({ executionId: output.executionId });
    await swept(clock, 6);

    expect({ ran, paid }).toEqual({ ran: ["booked", "refunded"], paid: ["primary"] });
    expect((await statusesOf(app)).at(-1)).toBe("cancelled");
  });

  test("a tree held by the undo of its failure: a stop names what is left undone too", async ({
    app,
  }) => {
    await execute(app, SeedStart, { text: "order 42" });
    changeCalls(ENVELOPE, LOST);
    const output = await execute(app, UndoStart, { text: "order 42" }, { threadId: THREAD });
    expect(output).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });

    expect(await app.stop(THREAD)).toEqual({ state: "stopped" });

    const kept = await keptOf(app, output.executionId);
    expect(kept).toMatchObject({ status: "stopped", compensations: LEFT_BOOKED });
    // steps the stop left are told as not undone; none of them is an undo that ran and failed (#1860)
    expect(JSON.stringify(kept)).not.toContain("execution.compensation-failed");
  });

  test("a part of the tree held by its undo: a stop names what it cut off, and not a finished step no undo covered", async ({
    app,
    clock,
  }) => {
    await execute(app, SeedStart, { text: "order 42" });
    changeCalls(ENVELOPE, LOST);
    const output = await execute(app, PartStart, { text: "order 42" }, { threadId: THREAD });
    expect(output).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });

    expect(await app.stop(THREAD)).toEqual({ state: "stopped" });
    await swept(clock, 6);

    const kept = await keptOf(app, output.executionId);
    expect(kept).toMatchObject({ status: "stopped", compensations: LEFT_BOOKED });
    expect(kept?.compensations).toHaveLength(1);
    expect({ ran, paid }).toEqual({ ran: ["deposit", "booked"], paid: ["primary"] });
  });

  test("a part of the tree held by its undo, the key back and the hold lifted: the part is undone, its held child too (#1281 (10)), on its side path", async ({
    app,
    clock,
  }) => {
    await execute(app, SeedStart, { text: "order 42" });
    changeCalls(ENVELOPE, LOST);
    const output = await execute(app, PartStart, { text: "order 42" }, { threadId: THREAD });
    changeCalls(LOST, ENVELOPE);

    await app.liftHold({ executionId: output.executionId });
    await swept(clock, 6);

    // DepositWorkflow's entry is held by PartWorkflow, so #1281 (10) requires the join's .onError to undo it on the side path.
    expect({ ran, paid }).toEqual({
      ran: ["deposit", "booked", "refunded", "deposit returned"],
      paid: ["primary"],
    });
    expect(await heldIds(app)).toEqual([]);
    expect((await statusesOf(app)).at(-1)).toBe(ThreadStatus.Finished);
  });

  test("a child part held by its undo, the key back and the hold lifted: only the part is undone, parent deposit stays", async ({
    app,
    clock,
  }) => {
    await execute(app, SeedStart, { text: "order 42" });
    changeCalls(ENVELOPE, LOST);
    const output = await execute(app, ParentPartStart, { text: "order 42" }, { threadId: THREAD });
    expect(output).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });
    changeCalls(LOST, ENVELOPE);

    await app.liftHold({ executionId: output.executionId });
    await swept(clock, 6);

    expect({ ran, paid }).toEqual({
      ran: ["deposit", "booked", "refunded", "next"],
      paid: ["primary"],
    });
    expect(await heldIds(app)).toEqual([]);
    expect((await statusesOf(app)).at(-1)).toBe(ThreadStatus.Finished);
  });

  test("a child part held by its undo: a stop names what it cut off, not the parent deposit", async ({
    app,
    clock,
  }) => {
    await execute(app, SeedStart, { text: "order 42" });
    changeCalls(ENVELOPE, LOST);
    const output = await execute(app, ParentPartStart, { text: "order 42" }, { threadId: THREAD });
    expect(output).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });

    expect(await app.stop(THREAD)).toEqual({ state: "stopped" });
    await swept(clock, 6);

    const kept = await keptOf(app, output.executionId);
    expect(kept).toMatchObject({ status: "stopped", compensations: LEFT_BOOKED });
    expect(kept?.compensations).toHaveLength(1);
    expect({ ran, paid }).toEqual({ ran: ["deposit", "booked"], paid: ["primary"] });
  });
});

describe("the waiting rule (#1852): a hold waits for running steps, a lost holder holds unknown", () => {
  const pair = testWith(UnsealedCallApplication, {
    instances: 2,
    concurrency: TestConcurrency.Real,
    storage: "listed",
  });

  for (const isFirstLost of [false, true])
    pair(
      `nothing held or undone while the step runs; lifted where ${isFirstLost ? "the first instance is gone" : "it ran"}`,
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("two instances");
        await Promise.all(apps.map((app) => app.ready()));
        let letReturn = (): void => undefined;
        transfer.during = () =>
          new Promise<void>((resolve) => {
            letReturn = resolve;
          });
        await execute(first, SeedStart, { text: "order 42" });
        changeCalls(ENVELOPE, LOST);
        const call = execute(first, LateStart, { text: "order 42" }, { threadId: THREAD }).catch(
          (error: unknown) => error,
        );
        await until(() => ran.includes("booked"), "the booking");
        // Advance in small steps so the lease renews normally and stays inside the step timeout.
        await clock.advance(seconds(5));
        await clock.advance(seconds(5));
        expect(await heldIds(second)).toEqual([]);
        expect(ran).toEqual(["booked"]);

        letReturn();
        await until(() => ran.includes("transferred"), "the step's return");
        const output = await call;
        expect(output).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });
        const [executionId = ""] = await heldIds(second);
        expect(executionId).not.toBe("");
        if (isFirstLost) await first.close();
        changeCalls(LOST, ENVELOPE);
        await second.liftHold({ executionId });
        await until(async () => {
          await clock.advance(SWEEP_EVERY);
          return (await statusesOf(second)).at(-1) === ThreadStatus.Failed;
        }, "the tree's end");

        expect([...new Set(ran)].sort()).toEqual([
          "booked",
          "deposit returned",
          "refunded",
          "transferred",
        ]);
      },
    );

  pair(
    "an instance dies with its step running: takeover holds it as outcome unknown",
    async ({ apps, clock, leases }) => {
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances");
      await Promise.all(apps.map((app) => app.ready()));
      let letReturn = (): void => undefined;
      let blocked = false;
      transfer.during = () => {
        if (blocked) return Promise.resolve();
        blocked = true;
        return new Promise<void>((resolve) => {
          letReturn = resolve;
        });
      };
      await execute(first, SeedStart, { text: "order 42" });
      changeCalls(ENVELOPE, LOST);
      const call = execute(first, LateStart, { text: "order 42" }, { threadId: THREAD }).catch(
        (error: unknown) => error,
      );
      await until(() => ran.includes("booked"), "the booking");
      leases.freeze(first);
      await clock.advance(SWEEP_EVERY);
      await clock.advance(SWEEP_EVERY);
      await until(async () => (await heldIds(second)).length === 1, "the takeover hold");
      const held = await second.listHeld();
      expect(held.items).toHaveLength(1);
      const [executionId = ""] = held.items.map((item) => item.executionId);
      expect(ran).toEqual(["booked", "transferred", "deposit returned"]);

      // Once the dead holder's step returns, its lease is gone; the takeover already finished the tree's hold.
      letReturn();
      leases.thaw(first);
      await call;
      changeCalls(LOST, ENVELOPE);
      await second.liftHold({ executionId });
      await until(async () => {
        await clock.advance(SWEEP_EVERY);
        return (await statusesOf(second)).at(-1) === ThreadStatus.Failed;
      }, "the tree's end");
      expect([...new Set(ran)].sort()).toEqual([
        "booked",
        "deposit returned",
        "refunded",
        "transferred",
      ]);
    },
  );
});
