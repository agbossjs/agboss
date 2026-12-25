/**
 * #1843 — the ways a cancelled execution could end without the refund of a payment that was carried out: the list of the calls
 * in doubt could not be written, the caller's own signal ended the execution, a worker ran the payment. Each is refunded once,
 * and the step run again for the refund does nothing else.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { OutboundRecovery, Reconciliation, Ttl, type Idempotency } from "../../src/index.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours, seconds } from "../../src/units/index.js";
import { byHand } from "../helpers/by-hand.js";
import { execute } from "../helpers/flow.js";
import { resetLogged } from "../helpers/log.js";
import { did, resetOrder, sent } from "./fixtures/cancelled-call.workflow.js";
import {
  AboveStart,
  bank,
  BesideStart,
  FarStart,
  inRow,
  levers,
  OwedUndoApplication,
  passes,
  resetOwed,
  unanswered,
} from "./fixtures/owed-undo.workflow.js";

const test = testWith(OwedUndoApplication, { storage: "listed" });
const THREAD = "t-order";
const TENANT = { tenantId: "default" };
const ORDER = { text: "order 42" };
const REFUNDED = ["charge", "refund of ch-1"];

beforeEach(() => {
  resetOrder();
  resetOwed();
  resetLogged();
});

const statusOf = async (app: TestApp) => (await app.getStatusHistory(THREAD)).at(-1)?.toStatus;
const heldOf = async (app: TestApp) => (await app.listHeld(TENANT)).items;
const swept = async (clock: VirtualClock): Promise<void> => {
  for (let sweep = 0; sweep < 5; sweep += 1) await clock.advance(SWEEP_EVERY);
};

const settle = async (app: TestApp) => {
  const [call] = (await app.pendingOutboundCallsOf(TENANT)).calls;
  await app.settleOutboundCall({
    ...{ id: String(call?.idempotencyKey), outcome: "executed", result: { id: "ch-1" } },
    ...{ actor: { id: "ada" }, reason: "looked in the bank's books" },
  });
};

/** An operator finds the payment in the bank's books, once the call's own time is over. */
async function foundPaid(app: TestApp, clock: VirtualClock): Promise<void> {
  await clock.advance(seconds(6));
  await settle(app);
  await swept(clock);
}

const paid = async (times = 1) => {
  await vi.waitFor(() => {
    expect(sent).toHaveLength(times);
  });
};

/** The store refuses the first `times` writes of the list of calls in doubt; `refused` counts them. */
function listRefused(app: TestApp, times: number) {
  const trees = app.resolve(ExecutionTreeRepository);
  const save = trees.saveIfAbsentInTree.bind(trees);
  const count = { refused: 0, times };
  vi.spyOn(trees, "saveIfAbsentInTree").mockImplementation((tree, key, value) => {
    if (!key.startsWith("@agboss/effects-unknown/") || count.refused >= count.times)
      return save(tree, key, value);
    count.refused += 1;
    return Promise.reject(new Error("the store is away"));
  });
  return count;
}

/** The tree waits for the payment's outcome, then refunds it once and ends cancelled. */
async function refundedOnce(app: TestApp, clock: VirtualClock): Promise<void> {
  expect(await heldOf(app)).toMatchObject([
    { reason: "effect-outcome-unknown", onLift: "ends", unknownEffects: [{ name: "charge" }] },
  ]);
  await foundPaid(app, clock);
  expect(sent).toEqual(REFUNDED);
  if (did.includes("booked")) expect(did).toContain("unbooked");
  expect(await statusOf(app)).toBe("cancelled");
  expect(await heldOf(app)).toEqual([]);
}

describe("#1843: the list of the calls in doubt could not be written", () => {
  for (const [what, times] of [
    ["as the payment's step was held", 1],
    ["as the payment's step was held and as its hold was raised", 2],
  ] as const)
    test(`${what}: cancelled, it is owed all the same`, async ({ app, clock }) => {
      await app.ready();
      const count = listRefused(app, times);
      await execute(app, inRow.start, ORDER, { threadId: THREAD }).catch(() => undefined);
      await swept(clock);

      expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });

      expect(count.refused).toBe(times);
      await refundedOnce(app, clock);
    });

  for (const [where, start] of [
    ["in a row", inRow.start],
    ["in a branch of a launch", BesideStart],
  ] as const)
    test(`as the cancel cut the payment off, ${where}: it is owed all the same`, async ({
      app,
      clock,
    }) => {
      await app.ready();
      const count = listRefused(app, 1);
      bank.charge = unanswered;
      const placed = execute(app, start, ORDER, { threadId: THREAD });
      await paid();

      expect(await app.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
      await placed;

      expect(count.refused).toBe(1);
      await foundPaid(app, clock);
      expect(sent).toEqual(REFUNDED);
      expect(await statusOf(app)).toBe("cancelled");
    });
});

/** The next `times` listings of the tree's calls fail; `refused` counts them. */
function callsUnread(app: TestApp, times: number) {
  const calls = app.resolve(OutboundCallRepository);
  const read = calls.findAllByTenantIdAndRootExecutionId.bind(calls);
  const count = { refused: 0 };
  vi.spyOn(calls, "findAllByTenantIdAndRootExecutionId").mockImplementation((tenantId, root) => {
    if (count.refused >= times) return read(tenantId, root);
    count.refused += 1;
    return Promise.reject(new Error("the store is away"));
  });
  return count;
}

describe("#1843: the hold itself lists the call its step could not", () => {
  test("so it ends by itself once the call is settled", async ({ app, clock }) => {
    await app.ready();
    const count = listRefused(app, 1);
    await execute(app, inRow.start, ORDER, { threadId: THREAD });

    expect(count.refused).toBe(1);
    expect(await heldOf(app)).toMatchObject([
      { reason: "effect-outcome-unknown", unknownEffects: [{ name: "charge" }] },
    ]);
    await foundPaid(app, clock);

    expect(await statusOf(app)).toBe("finished");
    expect(did).toEqual(["booked", "next"]);
    expect(sent).toEqual(["charge"]);
  });
});

describe("#1843: neither the list nor the calls can be had as a cancelled execution ends", () => {
  test("the execution does not end: another take of it finds the payment owed", async ({
    app,
    clock,
  }) => {
    await app.ready();
    listRefused(app, 1);
    const count = callsUnread(app, 1);
    bank.charge = unanswered;
    const placed = execute(app, inRow.start, ORDER, { threadId: THREAD }).catch(() => undefined);
    await paid();

    await app.cancel(THREAD).catch(() => undefined);
    await placed;
    expect(count.refused).toBe(1);
    expect(await statusOf(app)).not.toBe("cancelled");
    await swept(clock);

    await refundedOnce(app, clock);
  });

  test("found paid before another take of it: refunded from the call's own record", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const list = listRefused(app, Number.POSITIVE_INFINITY);
    bank.charge = unanswered;
    const placed = execute(app, inRow.start, ORDER, { threadId: THREAD }).catch(() => undefined);
    await paid();
    await app.cancel(THREAD).catch(() => undefined);
    await placed;
    await clock.advance(seconds(6));
    await settle(app);
    expect(await statusOf(app)).not.toBe("cancelled");
    list.times = 0;

    await swept(clock);

    expect(sent).toEqual(REFUNDED);
    expect(await statusOf(app)).toBe("cancelled");
    expect(await heldOf(app)).toEqual([]);
  });
});

describe("#1843: the caller's own signal ends the execution", () => {
  /** Aborted by its caller while the payment is out. */
  async function aborted(app: TestApp, start: typeof inRow.start): Promise<void> {
    await app.ready();
    bank.charge = unanswered;
    const caller = new AbortController();
    const placed = execute(app, start, ORDER, { threadId: THREAD, signal: caller.signal });
    await paid();
    caller.abort();
    await placed;
  }

  for (const [where, start] of [
    ["in a row", inRow.start],
    ["in a branch of a launch", BesideStart],
    ["in a child workflow", AboveStart],
  ] as const)
    test(`over a payment in doubt, ${where}: held for it, then refunded once`, async ({
      app,
      clock,
    }) => {
      await aborted(app, start);
      await refundedOnce(app, clock);
    });

  test("the payment is answered after the hold: refunded, with nobody's word", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const answer = byHand<{ id: string }>();
    bank.charge = () => answer.promise;
    const caller = new AbortController();
    const placed = execute(app, inRow.start, ORDER, { threadId: THREAD, signal: caller.signal });
    await paid();
    caller.abort();
    await clock.advance(seconds(5));
    await placed;
    expect(await heldOf(app)).toHaveLength(1);

    answer.resolve({ id: "ch-1" });
    await vi.waitFor(async () => {
      expect((await app.pendingOutboundCallsOf(TENANT)).calls).toEqual([]);
    });
    await swept(clock);

    expect(sent).toEqual(REFUNDED);
    expect(await statusOf(app)).toBe("cancelled");
  });

  test("a call refused for certain before the payment is not sent again", async ({
    app,
    clock,
  }) => {
    const send = vi.fn((): Promise<object> => Promise.reject(new Error("no such number")));
    levers.first = (idempotency) =>
      idempotency
        .sendOnce({
          ...{ name: "notice", target: "sms", request: { order: 42 } },
          ...{ timeout: seconds(5), ttl: Ttl.Forever, send, isDefiniteFailure: () => true },
          recovery: OutboundRecovery.permanentLookup<object>(() => Reconciliation.unknown("?")),
        })
        .catch(() => undefined);
    await aborted(app, inRow.start);
    await foundPaid(app, clock);

    expect(passes).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(1);
    // nor is it in doubt again: its record says still that it failed
    expect((await app.pendingOutboundCallsOf(TENANT)).calls).toEqual([]);
  });

  test("the step sees the cancel it is, with the caller's reason as its cause", async ({ app }) => {
    await app.ready();
    const signals: AbortSignal[] = [];
    bank.charge = (signal) => {
      signals.push(signal);
      return unanswered(signal);
    };
    const caller = new AbortController();
    const placed = execute(app, inRow.start, ORDER, { threadId: THREAD, signal: caller.signal });
    await paid();
    const reason = new Error("the customer closed the page");
    caller.abort(reason);
    await placed;

    const [signal] = signals;
    expect(signal?.reason).toBeInstanceOf(ExecutionCancelledError);
    expect(signal?.reason).toHaveProperty("cause", reason);
  });

  type Effect = (idempotency: Idempotency, ran: () => void) => Promise<unknown>;
  const effects: readonly (readonly [string, Effect])[] = [
    [
      "a new runOnce",
      (idempotency, ran) =>
        idempotency.runOnce({
          ...{ name: "ledger", ttl: hours(1) },
          execute: () => {
            ran();
            return Promise.resolve({});
          },
        }),
    ],
    [
      "a new sendOnce",
      (idempotency, ran) =>
        idempotency.sendOnce({
          ...{ name: "notice", target: "mail", request: { order: 42 } },
          ...{ timeout: seconds(5), ttl: Ttl.Forever },
          recovery: OutboundRecovery.permanentLookup<object>(() => Reconciliation.unknown("?")),
          send: () => {
            ran();
            return Promise.resolve({});
          },
        }),
    ],
    ["a fenced write", (idempotency, ran) => idempotency.fenced("ledger", ran)],
  ];

  for (const [what, effect] of effects)
    test(`${what} of the step run for the refund is refused`, async ({ app, clock }) => {
      const ran = vi.fn();
      const refusals: unknown[] = [];
      levers.again = async (idempotency) => {
        await effect(idempotency, ran).catch((error: unknown) => refusals.push(error));
      };
      await aborted(app, inRow.start);
      await foundPaid(app, clock);

      expect(passes).toHaveLength(2);
      expect(ran).not.toHaveBeenCalled();
      expect(refusals).toMatchObject([{ code: "execution.cancelled.fenced" }]);
      expect(sent).toEqual(["charge"]);
      expect(await heldOf(app)).toMatchObject([
        { unknownEffects: [{ name: "charge", needsUndoByHand: true }] },
      ]);
    });
});

describe("#1843: a worker runs the payment's workflow", () => {
  test("cancelled over the payment in doubt: refunded once", async ({ app, clock }) => {
    await app.ready();
    const placed = execute(app, FarStart, ORDER, { threadId: THREAD });
    for (let look = 0; look < 10 && sent.length === 0; look += 1) await clock.advance(seconds(1));
    await clock.advance(seconds(2));
    await app.cancel(THREAD);

    await foundPaid(app, clock);

    expect(sent).toEqual(REFUNDED);
    expect(did).toEqual(["booked", "unbooked"]);
    expect(await statusOf(app)).toBe("cancelled");
    expect(await heldOf(app)).toEqual([]);
    await placed;
  });
});
