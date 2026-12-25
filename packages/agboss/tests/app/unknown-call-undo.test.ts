/**
 * #1843 — an execution cancelled over a payment that turns out to be carried out. Its undo needs what the payment's step
 * returns, and the step never did: the step's own code runs once more, on the stored result alone, and the undo runs once.
 * It sends nothing new; when nothing can be learned from it, the tree stays held for a person.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  ExecutionAuditEventKind,
  ExecutionHistoryRepository,
  OutboundCallEventOutcome,
  OutboundRecovery,
  Reconciliation,
  type Idempotency,
} from "../../src/index.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours, seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { did, resetOrder, sent } from "./fixtures/cancelled-call.workflow.js";
import {
  AboveStart,
  BesideStart,
  inRow,
  levers,
  observed,
  once,
  OwedUndoApplication,
  passes,
  resetOwed,
} from "./fixtures/owed-undo.workflow.js";

const test = testWith(OwedUndoApplication, { storage: "listed" });
const THREAD = "t-order";
const TENANT = { tenantId: "default" };
const FOR_UNDO = { isAborted: true, isForUndo: true };
const FIRST = { isAborted: false, isForUndo: false };
const REFUNDED = ["charge", "refund of ch-1"];

beforeEach(() => {
  resetOrder();
  resetOwed();
  resetLogged();
});

const statusOf = async (app: TestApp) => (await app.getStatusHistory(THREAD)).at(-1)?.toStatus;
const heldOf = async (app: TestApp) => (await app.listHeld(TENANT)).items;
const swept = async (clock: VirtualClock): Promise<void> => {
  for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
};

/** Cancelled over the payment in doubt, which an operator then finds carried out. */
async function cancelledThenPaid(
  app: TestApp,
  clock: VirtualClock,
  start: typeof inRow.start,
  result: { readonly result?: unknown } = { result: { id: "ch-1" } },
  afterwards: () => Promise<void> = () => swept(clock),
) {
  const output = await execute(app, start, { text: "order 42" }, { threadId: THREAD });
  expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
  await clock.advance(seconds(6));
  const [call] = (await app.pendingOutboundCallsOf(TENANT)).calls;
  await app.settleOutboundCall({
    ...{ id: String(call?.idempotencyKey), outcome: "executed", ...result },
    ...{ actor: { id: "ada" }, reason: "looked in the bank's books" },
  });
  await afterwards();
  return output;
}

describe("#1843: the payment was carried out, and is undone", () => {
  for (const [where, start] of [
    ["in a row", inRow.start],
    ["in a branch of a launch", BesideStart],
    ["in a child workflow", AboveStart],
  ] as const)
    test(`${where}: undone once from what its step returns, and nothing after it runs`, async ({
      app,
      clock,
    }) => {
      await cancelledThenPaid(app, clock, start);

      expect(sent).toEqual(REFUNDED);
      expect(passes).toEqual([FIRST, FOR_UNDO]);
      expect(did).not.toContain("next");
      expect(await statusOf(app)).toBe("cancelled");
      expect(await heldOf(app)).toEqual([]);
      await swept(clock);
      expect(sent).toEqual(REFUNDED);
    });

  test("told as what it is: to the observers, in the history and in the audit log", async ({
    app,
    clock,
  }) => {
    const { executionId } = await cancelledThenPaid(app, clock, inRow.start);

    expect(observed).toEqual([false, true]);
    const [kept] = await app.resolve(ExecutionHistoryRepository).findAllByExecutionId(executionId);
    expect(kept?.compensations.map(({ compensated }) => compensated)).toMatchObject([
      { nodeId: "book-action" },
      { nodeId: "charge-action", isForUndo: true },
    ]);
    const rows = await app.auditLogOf({ ...TENANT, rootExecutionId: executionId });
    const calls = rows.filter((row) => row.kind === ExecutionAuditEventKind.OutboundCall);
    const replayed = calls.filter((row) => row.outcome === OutboundCallEventOutcome.Replayed);
    expect(replayed).toMatchObject([{ name: "charge", step: { isForUndo: true } }]);
    const sending = calls.filter((row) => row.outcome === OutboundCallEventOutcome.Recorded);
    expect(sending.map((row) => row.step.isForUndo)).toEqual([undefined, undefined]);
  });
});

describe("#1843: nothing can be learned from the step", () => {
  /** Held for a person: the call named, the cancel not lost, nothing refunded, and no try after the first. */
  async function expectByHand(app: TestApp, clock: VirtualClock, runs: number) {
    expect(sent).toEqual(["charge"]);
    expect(passes).toHaveLength(runs);
    expect(await heldOf(app)).toMatchObject([
      {
        reason: "effect-outcome-unknown",
        unknownEffects: [{ name: "charge", needsUndoByHand: true }],
      },
    ]);
    expect(logged.filter(({ code }) => code === "compensation.undo-not-learned")).toHaveLength(1);
    await swept(clock);
    expect(passes).toHaveLength(runs);
    expect(await statusOf(app)).toBe("held");
  }

  test("an action that is not idempotent is not run again", async ({ app, clock }) => {
    await cancelledThenPaid(app, clock, once.start);
    await expectByHand(app, clock, 1);
  });

  test("the operator gave no result", async ({ app, clock }) => {
    await cancelledThenPaid(app, clock, inRow.start, {});
    await expectByHand(app, clock, 2);
  });

  const refused: readonly (readonly [string, (idempotency: Idempotency) => Promise<unknown>])[] = [
    [
      "a new runOnce",
      (idempotency) =>
        idempotency.runOnce({
          ...{ name: "ledger", ttl: hours(1) },
          execute: () => {
            did.push("written");
            return Promise.resolve({});
          },
        }),
    ],
    [
      "a new sendOnce",
      (idempotency) =>
        idempotency.sendOnce({
          ...{ name: "tip", target: "bank", request: {}, timeout: seconds(5), ttl: hours(1) },
          recovery: OutboundRecovery.permanentLookup<object>(() => Reconciliation.unknown("no")),
          send: () => {
            sent.push("tip");
            return Promise.resolve({});
          },
        }),
    ],
  ];
  for (const [what, effect] of refused) {
    test(`${what} is refused`, async ({ app, clock }) => {
      levers.again = effect;
      await cancelledThenPaid(app, clock, inRow.start);
      await expectByHand(app, clock, 2);
      expect(did).not.toContain("written");
    });

    test(`${what} is refused also when the step swallows the refusal`, async ({ app, clock }) => {
      levers.again = (idempotency) => effect(idempotency).catch(() => undefined);
      await cancelledThenPaid(app, clock, inRow.start);
      await expectByHand(app, clock, 2);
    });
  }

  test("a step that throws is tried once more by a lift, and then undone", async ({
    app,
    clock,
  }) => {
    levers.again = () => Promise.reject(new Error("the shop is down"));
    const { executionId } = await cancelledThenPaid(app, clock, inRow.start);
    await expectByHand(app, clock, 2);

    await app.liftHold({ executionId });
    await swept(clock);
    expect(passes).toHaveLength(3);
    expect(await statusOf(app)).toBe("held");
    // told once for each try
    expect(logged.filter(({ code }) => code === "compensation.undo-not-learned")).toHaveLength(2);

    delete levers.again;
    await app.liftHold({ executionId });
    await swept(clock);
    expect(sent).toEqual(REFUNDED);
    expect(await statusOf(app)).toBe("cancelled");
  });

  test("a step that never returns is given up at its timeout", async ({ app, clock }) => {
    levers.again = () => new Promise(() => undefined);
    await cancelledThenPaid(app, clock, inRow.start, undefined, async () => {
      // in steps shorter than the lease, which is renewed meanwhile
      for (let step = 0; step < 18; step += 1) await clock.advance(seconds(5));
    });
    await expectByHand(app, clock, 2);
  });

  test("cancelled again: no second try", async ({ app, clock }) => {
    await cancelledThenPaid(app, clock, inRow.start, {});
    await app.cancel(THREAD).catch(() => undefined);
    await expectByHand(app, clock, 2);
  });

  test("app.stop is the way out", async ({ app, clock }) => {
    await cancelledThenPaid(app, clock, once.start);
    expect(await app.stop(THREAD)).toEqual({ state: "stopped" });
    expect(await heldOf(app)).toEqual([]);
  });
});
