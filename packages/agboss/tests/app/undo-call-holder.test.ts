/**
 * #1868: an undo whose call another holder is making now — under a lease that still lives — waits for that holder: it neither
 * sends a second call nor fails. What the holder left when its lease ended is replayed, or asked for.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutboundCallError } from "../../src/core/error-families/effect-errors.js";
import {
  OutboundCallSendStatus,
  OutboundCallStatus,
  OutboundRecovery,
  Reconciliation,
} from "../../src/index.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";
import type { EffectKey } from "../../src/stores/index.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import { keyOf, leaseOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { recorded } from "../../src/testing/contracts/outbound-call-data.js";
import { seconds } from "../../src/units/index.js";
import {
  outboundFrame,
  rejectionOf,
  type OutboundFrameOptions,
} from "../helpers/outbound-frame.js";

const UNDO = "execution-2:charge-action:1:compensation";

afterEach(() => {
  vi.restoreAllMocks();
});

/** The child's instance and the root's holder undo one step; `counts` are the root's own sends and questions. */
async function twoHolders(isUndo = true, options: OutboundFrameOptions = {}) {
  const frame = outboundFrame(options);
  const stores = { calls: frame.store, leases: frame.leases };
  const keyed = (lease: ExecutionLease): EffectKey =>
    effectKeyForTesting(keyOf(lease, "refund", UNDO), isUndo ? { isCompensation: true } : {});
  const childLease = await leaseOf(stores, "execution-2");
  const child = keyed(childLease);
  const root = keyed(await leaseOf(stores, "execution-1"));
  const counts = { sent: 0, asked: 0 };
  const refund = (asking: () => Promise<void> = () => Promise.resolve()) =>
    frame.send(root, {
      target: "payments",
      operation: "refund",
      request: {},
      recovery: OutboundRecovery.permanentLookup<{ id: string }>(async () => {
        counts.asked += 1;
        await asking();
        return Reconciliation.completed({ id: "asked" });
      }),
      send: () => {
        counts.sent += 1;
        return Promise.resolve({ id: "sent" });
      },
    });
  return { frame, stores, childLease, child, root, counts, refund };
}

/** The child's instance recorded the refund and sends it. */
async function sentByChild(isUndo = true, options: OutboundFrameOptions = {}) {
  const site = await twoHolders(isUndo, options);
  await recorded(site.stores, site.child, { attemptOwner: "child-owner" });
  return site;
}

describe("an undo's call another lease has under way", () => {
  it("waits while that lease lives, then gives the answer its holder got", async () => {
    const { frame, child, counts, refund } = await sentByChild();
    let outcome: unknown;
    const undone = refund().then((value) => (outcome = value));

    await frame.clock.advance(seconds(20));
    expect(outcome).toBeUndefined();
    await frame.store.markCompleted(child, "child-owner", '{"id":"child"}', null);
    await frame.clock.advance(seconds(1));

    expect(await undone).toMatchObject({
      status: OutboundCallSendStatus.Replayed,
      result: { id: "child" },
    });
    expect(counts).toEqual({ sent: 0, asked: 0 });
  });

  it("the lease ends with no answer kept: the call is asked for, not sent", async () => {
    const { frame, childLease, counts, refund } = await sentByChild();
    const undone = refund();
    await frame.clock.advance(seconds(3));
    expect(counts.asked).toBe(0);

    await frame.leases.release(childLease);
    await frame.clock.advance(seconds(1));

    expect(await undone).toMatchObject({
      status: OutboundCallSendStatus.Reconciled,
      result: { id: "asked" },
    });
    expect(counts).toEqual({ sent: 0, asked: 1 });
  });

  it("both record at the same moment and the other is first: waits for its answer", async () => {
    const { frame, stores, child, counts, refund } = await twoHolders();
    const save = frame.store.saveIfAbsent.bind(frame.store);
    vi.spyOn(frame.store, "saveIfAbsent").mockImplementationOnce(async (key, intent) => {
      await recorded(stores, child, { attemptOwner: "child-owner" });
      return save(key, intent);
    });
    let outcome: unknown;
    const undone = refund().then((value) => (outcome = value));

    await frame.clock.advance(seconds(3));
    expect(outcome).toBeUndefined();
    await frame.store.markCompleted(child, "child-owner", '{"id":"child"}', null);
    await frame.clock.advance(seconds(1));

    expect(await undone).toMatchObject({
      status: OutboundCallSendStatus.Replayed,
      result: { id: "child" },
    });
    expect(counts).toEqual({ sent: 0, asked: 0 });
  });

  it("the other holder moves the call as this one asks, then its lease ends: asked for again", async () => {
    const { frame, stores, childLease, child, root, counts, refund } = await twoHolders();
    await recorded(stores, root, { attemptOwner: "gone-owner" });
    let outcome: unknown;
    const undone = refund(async () => {
      if (counts.asked > 1) return;
      const gone = { attempt: 1, attemptOwner: "gone-owner" };
      const claim = { attempt: 2, attemptOwner: "child-owner" };
      const pending = { status: OutboundCallStatus.Pending, ...gone };
      expect(await frame.store.markPending(child, pending, claim)).toBe(true);
    }).then((value) => (outcome = value));

    await frame.clock.advance(seconds(3));
    expect({ outcome, counts }).toEqual({ outcome: undefined, counts: { sent: 0, asked: 1 } });
    await frame.leases.release(childLease);
    await frame.clock.advance(seconds(1));

    expect(await undone).toMatchObject({ status: OutboundCallSendStatus.Reconciled });
    expect(counts).toEqual({ sent: 0, asked: 2 });
  });

  it("the undo's own bound ends the waiting: nothing sent, the call still pending", async () => {
    const bound = new AbortController();
    const { frame, root, counts, refund } = await sentByChild(true, { signal: bound.signal });
    const refused = rejectionOf(refund());
    await frame.clock.advance(seconds(3));

    const over = new Error("the undo took too long");
    bound.abort(over);

    expect(await refused).toBe(over);
    expect(counts).toEqual({ sent: 0, asked: 0 });
    expect(await frame.store.findByKey(root)).toMatchObject({
      ...{ status: OutboundCallStatus.Pending, attemptOwner: "child-owner", attempt: 1 },
    });
  });

  it("a step that is no undo does not wait: in flight, as before", async () => {
    const { counts, refund } = await sentByChild(false);

    expect(await rejectionOf(refund())).toBeInstanceOf(OutboundCallError.InFlight);
    expect(counts).toEqual({ sent: 0, asked: 0 });
  });
});
