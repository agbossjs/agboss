/**
 * #1843 — a cancel of an execution whose payment may have been carried out. A payment with an undo keeps the tree held, the
 * cancel remembered, until somebody says what became of it: only then is it known what is left to undo. A payment without one
 * is nothing the cancel could act on: the tree ends cancelled, and the call is told, audited and can still be settled.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { Application, ExecutionAuditEventKind, ExecutionStatus } from "../../src/index.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  CancelledCallApplication,
  did,
  final,
  gateway,
  ParentStart,
  plain,
  refundable,
  resetOrder,
  sent,
  ShortUndoApplication,
} from "./fixtures/cancelled-call.workflow.js";

sqliteFilePerTest();

@Application({
  name: "short-undo-sqlite-application",
  version: "1.0.0",
  workflows: [refundable.workflow],
  budgets: TEST_BUDGETS,
  providers: [RecordingLogger],
  storage: sqliteTestStorage({ pii: { secret: "SHORT_UNDO_PII_SECRET" } }),
  retention: { executionRecords: hours(24) },
  executionLimits: { compensationTimeout: seconds(3) },
})
class ShortUndoSqliteApplication {}

const test = testWith(CancelledCallApplication);
const THREAD = "t-order";
const ORDER = { text: "order 42" };
const TENANT = { tenantId: "default" };
const settlement = { actor: { id: "ada" }, reason: "looked in the bank's books" };
const LEFT = "execution.cancelled-with-unknown-calls";

beforeEach(() => {
  resetOrder();
  resetLogged();
});

const statusOf = async (app: TestApp) => (await app.getStatusHistory(THREAD)).at(-1)?.toStatus;
const heldOf = async (app: TestApp) => (await app.listHeld(TENANT)).items;
const swept = async (clock: VirtualClock): Promise<void> => {
  for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
};
const pendingIds = async (app: TestApp) =>
  (await app.pendingOutboundCallsOf(TENANT)).calls.map((call) => call.idempotencyKey);

/** Settles the one pending call, once the call's own time is over. */
async function settled(app: TestApp, clock: VirtualClock, outcome: "executed" | "not-executed") {
  await clock.advance(seconds(6));
  const [id] = await pendingIds(app);
  await app.settleOutboundCall({ ...settlement, id: id ?? "", outcome });
}

const placed = (app: TestApp, start: typeof refundable.start) =>
  execute(app, start, ORDER, { threadId: THREAD });

/** A tree of `start` whose payment is out and unanswered. */
function paying(app: TestApp, start: typeof refundable.start) {
  gateway.mode = "slow";
  return placed(app, start);
}

describe("#1843: cancelled, and the payment in doubt has an undo", () => {
  test("held: the cancel is taken, what is known is undone, the tree waits for the payment's outcome", async ({
    app,
    clock,
  }) => {
    const { executionId } = await placed(app, refundable.start);

    expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });

    expect(did).toEqual(["booked", "unbooked"]);
    const held = await heldOf(app);
    expect(held).toMatchObject([
      {
        executionId,
        reason: "effect-outcome-unknown",
        onLift: "ends",
        unknownEffects: [{ name: "charge", callId: (await pendingIds(app))[0] }],
      },
    ]);
    // the framework's own notes on the call are nobody else's
    expect(Object.keys(held[0]?.unknownEffects?.[0] ?? {}).sort()).toEqual([
      "callId",
      "executionId",
      "name",
    ]);
    await swept(clock);
    expect(await statusOf(app)).toBe("held");
    expect({ did, sent }).toEqual({ did: ["booked", "unbooked"], sent: ["charge"] });
    // asked again, the answer is the same, and nothing is done twice
    expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
    expect(did).toEqual(["booked", "unbooked"]);
  });

  test("cancelled while the payment is out: held for it just the same", async ({ app }) => {
    const run = paying(app, refundable.start);
    await vi.waitFor(() => {
      expect(sent).toEqual(["charge"]);
    });

    expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });

    expect(await run).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });
    expect(await heldOf(app)).toMatchObject([
      { onLift: "ends", unknownEffects: [{ name: "charge", callId: (await pendingIds(app))[0] }] },
    ]);
    expect(did).toEqual(["booked", "unbooked"]);
  });

  test("settled as not executed: nothing of it is undone, the tree ends cancelled", async ({
    app,
    clock,
  }) => {
    await placed(app, refundable.start);
    await app.cancel(THREAD);

    await settled(app, clock, "not-executed");
    await swept(clock);

    expect(await statusOf(app)).toBe("cancelled");
    expect({ did, sent }).toEqual({ did: ["booked", "unbooked"], sent: ["charge"] });
    expect(await heldOf(app)).toEqual([]);
  });

  test("app.cancelHeld takes the cancel too", async ({ app }) => {
    const { executionId } = await placed(app, refundable.start);

    const { items } = await app.cancelHeld({ executionId });

    expect(items).toMatchObject([{ outcome: "cancelled" }]);
    expect(await heldOf(app)).toMatchObject([{ executionId, onLift: "ends" }]);
  });

  test("app.stop is still the way out without an undo", async ({ app }) => {
    await placed(app, refundable.start);
    await app.cancel(THREAD);

    expect(await app.stop(THREAD)).toEqual({ state: "stopped" });
    expect(await heldOf(app)).toEqual([]);
    expect(did).toEqual(["booked", "unbooked"]);
  });
});

describe("#1843: cancelled, and the payment in doubt has no undo", () => {
  const cases = [
    ["beside a step with an undo", final.start, ["booked", "unbooked"]],
    ["in a workflow without any undo", plain.start, []],
    ["in a child workflow", ParentStart, ["booked", "unbooked"]],
  ] as const;

  /** The end of a tree that left its payment in doubt: told, audited, still to be settled. */
  async function expectLeft(app: TestApp, clock: VirtualClock, rootExecutionId: string) {
    expect(await statusOf(app)).toBe("cancelled");
    expect(await heldOf(app)).toEqual([]);
    const [callId, ...others] = await pendingIds(app);
    expect(others).toEqual([]);
    const told = logged.filter((entry) => entry.code === LEFT);
    expect(told).toHaveLength(1);
    expect(told[0]?.message).toContain(String(callId));
    expect(told[0]?.message).toContain("final-pay-action");
    const rows = await app.auditLogOf({ ...TENANT, rootExecutionId });
    expect(rows.filter((row) => row.kind === ExecutionAuditEventKind.OutboundCallLeft)).toEqual([
      expect.objectContaining({
        name: "charge",
        target: "bank",
        idempotencyKey: callId,
        step: { nodeId: "final-pay-action", visitNumber: 1 },
      }),
    ]);
    await settled(app, clock, "executed");
    expect(await pendingIds(app)).toEqual([]);
    expect(sent).toEqual(["charge"]);
  }

  for (const [where, start, before] of cases) {
    test(`${where}, held: the tree ends, the call is told and can still be settled`, async ({
      app,
      clock,
    }) => {
      const { executionId } = await placed(app, start);

      expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: false });

      expect(did).toEqual(before);
      await expectLeft(app, clock, executionId);
    });

    test(`${where}, its payment out: the tree ends, the call is told and can still be settled`, async ({
      app,
      clock,
    }) => {
      const run = paying(app, start);
      await vi.waitFor(() => {
        expect(sent).toEqual(["charge"]);
      });

      await app.cancel(THREAD);

      const output = await run;
      expect(output.status).toBe(ExecutionStatus.Cancelled);
      expect(did).toEqual(before);
      await expectLeft(app, clock, output.executionId);
    });

    test(`${where}, its caller gone while the payment is out: the same`, async ({ app, clock }) => {
      gateway.mode = "slow";
      const caller = new AbortController();
      const run = execute(app, start, ORDER, { threadId: THREAD, signal: caller.signal });
      await vi.waitFor(() => {
        expect(sent).toEqual(["charge"]);
      });

      caller.abort();

      const output = await run;
      expect(output.status).toBe(ExecutionStatus.Cancelled);
      expect(did).toEqual(before);
      await expectLeft(app, clock, output.executionId);
    });
  }
});

describe("#1843: the outcome comes while the cancel is under way, or long after", () => {
  test("settled as executed in the middle of the cancel's own undo: refunded once", async ({
    app,
    clock,
  }) => {
    await placed(app, refundable.start);
    await clock.advance(seconds(6));
    const [id] = await pendingIds(app);
    gateway.whileUnbooking = () =>
      app.settleOutboundCall({
        ...{ ...settlement, id: id ?? "", outcome: "executed", result: { id: "ch-1" } },
      });

    await app.cancel(THREAD);
    await swept(clock);

    expect(await statusOf(app)).toBe("cancelled");
    expect(await heldOf(app)).toEqual([]);
    expect(sent).toEqual(["charge", "refund"]);
    expect(did).not.toContain("next");
  });

  for (const [store, appClass] of [
    ["memory", ShortUndoApplication],
    ["sqlite", ShortUndoSqliteApplication],
  ] as const) {
    const shortUndo = testWith(appClass, { storage: "listed" });
    const shortUndoPair = testWith(appClass, { storage: "listed", instances: 2 });

    const warningsFor = (code: string) => logged.filter((entry) => entry.code === code);

    /** Cancelled while the payment is out at a gateway that hears no abort: the pass waits and warns once after compensationTimeout. */
    async function cancelledOverDeaf(app: TestApp, clock: VirtualClock) {
      gateway.mode = "deaf";
      const run = placed(app, refundable.start);
      let isDone = false;
      void run.then(
        () => {
          isDone = true;
        },
        () => {
          isDone = true;
        },
      );
      await vi.waitFor(() => {
        expect(sent).toEqual(["charge"]);
      });
      expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
      // past compensationTimeout (3 s): warns once, still waiting, no hold and no terminal record yet
      await clock.advance(seconds(4));
      await vi.waitFor(() => {
        expect(warningsFor("compensation.step-still-running")).toHaveLength(1);
      });
      expect(isDone).toBe(false);
      expect(await heldOf(app)).toEqual([]);
      expect(await statusOf(app)).not.toBe("cancelled");
      expect(await statusOf(app)).not.toBe("held");
      return { run };
    }

    shortUndo(
      `(${store}) a payment that hears no abort, returns with an answer: warns once, waits, then refunds once`,
      async ({ app, clock }) => {
        const { run } = await cancelledOverDeaf(app, clock);

        gateway.answer.resolve({ id: "ch-1" });
        expect(await run).toMatchObject({ status: ExecutionStatus.Cancelled });
        await vi.waitFor(async () => {
          expect(await pendingIds(app)).toEqual([]);
        });
        await swept(clock);

        expect(await statusOf(app)).toBe("cancelled");
        expect(await heldOf(app)).toEqual([]);
        expect(sent).toEqual(["charge", "refund"]);
        expect(did).not.toContain("next");
      },
    );

    shortUndo(
      `(${store}) a payment that hears no abort, returns with outcome unknown: warns once, waits, then held`,
      async ({ app, clock }) => {
        const { run } = await cancelledOverDeaf(app, clock);

        gateway.answer.reject(new Error("socket hang up"));
        expect(await run).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });
        expect(await heldOf(app)).toMatchObject([
          {
            onLift: "ends",
            unknownEffects: [{ name: "charge", callId: (await pendingIds(app))[0] }],
          },
        ]);
        expect(sent).toEqual(["charge"]);
        expect(did).not.toContain("next");
      },
    );

    shortUndo(
      `(${store}) a payment that hears no abort, its caller gone: warns once, waits, then refunds once`,
      async ({ app, clock }) => {
        gateway.mode = "deaf";
        const caller = new AbortController();
        const run = execute(app, refundable.start, ORDER, {
          ...{ threadId: THREAD, signal: caller.signal },
        });
        await vi.waitFor(() => {
          expect(sent).toEqual(["charge"]);
        });
        caller.abort();
        await clock.advance(seconds(4));
        await vi.waitFor(() => {
          expect(warningsFor("compensation.step-still-running")).toHaveLength(1);
        });
        expect(await heldOf(app)).toEqual([]);

        gateway.answer.resolve({ id: "ch-1" });
        expect(await run).toMatchObject({ status: ExecutionStatus.Cancelled });
        await vi.waitFor(async () => {
          expect(await pendingIds(app)).toEqual([]);
        });
        await swept(clock);

        expect(await statusOf(app)).toBe("cancelled");
        expect(sent).toEqual(["charge", "refund"]);
      },
    );

    shortUndoPair(
      `(${store}) a payment that hears no abort, instance closes at shutdownTimeout: lease expires and next holder holds`,
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("two instances");
        await first.ready();
        await second.ready();
        gateway.mode = "deaf";
        const run = placed(first, refundable.start);
        run.catch(() => undefined);
        await vi.waitFor(() => {
          expect(sent).toEqual(["charge"]);
        });
        const cancelled = first.cancel(THREAD);
        cancelled.catch(() => undefined);
        const closing = first.close({ timeout: seconds(2) });
        await clock.advance(seconds(2));
        await closing;
        await clock.advance(seconds(35));
        await swept(clock);

        expect(await heldOf(second)).toMatchObject([
          {
            onLift: "ends",
            unknownEffects: [
              { name: "charge", executionId: "execution-1" },
              { name: "refundable-pay-action", executionId: "execution-1" },
            ],
          },
        ]);
        gateway.answer.reject(new Error("closed"));
        await run.catch(() => undefined);
      },
    );

    shortUndoPair(
      `(${store}) a payment that hears no abort, returns unknown, then instance closes before late undo: next holder stays held and refunds once when settled`,
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("two instances");
        await first.ready();
        await second.ready();
        const { run } = await cancelledOverDeaf(first, clock);

        gateway.answer.reject(new Error("socket hang up"));
        expect(await run).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });

        const closing = first.close({ timeout: seconds(2) });
        await clock.advance(seconds(2));
        await closing;
        await swept(clock);

        expect(await heldOf(second)).toMatchObject([
          {
            onLift: "ends",
            unknownEffects: [{ name: "charge", callId: (await pendingIds(second))[0] }],
          },
        ]);
        expect(sent).toEqual(["charge"]);
        expect(did).not.toContain("next");

        await clock.advance(seconds(6));
        const [id] = await pendingIds(second);
        await second.settleOutboundCall({
          ...settlement,
          id: id ?? "",
          outcome: "executed",
          result: { id: "ch-1" },
        });
        await swept(clock);

        expect(await statusOf(second)).toBe("cancelled");
        expect(await heldOf(second)).toEqual([]);
        expect(sent).toEqual(["charge", "refund"]);
        expect(did).not.toContain("next");
      },
    );
  }
});
