import { expect } from "vitest";
import { EffectUndoState, Reliance, UndoMark, undoerOf } from "../../infrastructure/effect-undo.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call.repository.js";
import type { ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import { undoMarkCases } from "./effect-undo.cases.js";
import { businessKeyOf, leaseOf } from "./fenced-effect-data.js";
import {
  intentOf,
  recorded,
  type OutboundCallCase,
  type OutboundCallTarget,
} from "./outbound-call-data.js";

/** The undo of an outbound call and who relies on it (#1621): the shared cases, and those of a call's own states. */

const BY = undoerOf("execution-1:charge-action:1");
const REQUEST = { maker: "owner-1", by: BY };

const pendingNotMarked: OutboundCallCase = {
  name: "#1621: a call that is still pending is not marked: nobody knows whether it took effect; once it ended it is",
  run: async ({ first, second }) => {
    const key = businessKeyOf(await leaseOf(first, "execution-1"));
    await recorded(first, key);

    expect(await second.calls.markUndoBegun(key, REQUEST)).toEqual({ mark: UndoMark.Pending });
    expect(await first.calls.findByKey(key)).not.toHaveProperty("undoState");
    expect(await first.calls.markCompleted(key, "owner-1", '"r"', null)).toBe(true);
    expect(await second.calls.markUndoBegun(key, REQUEST)).toEqual({ mark: UndoMark.Marked });
  },
};

const neverSentAgain: OutboundCallCase = {
  name: "#1621: a marked call is neither recorded nor made pending again, by its own execution neither, however it ended",
  run: async ({ first, second }) => {
    const key = businessKeyOf(await leaseOf(first, "execution-1"));
    await recorded(first, key);
    await first.calls.markFailed(
      key,
      "owner-1",
      { name: "DeclinedError", code: "DeclinedError", message: "declined" },
      null,
    );
    await first.calls.markUndoBegun(key, REQUEST);
    const failed = { status: OutboundCallStatus.Failed, attempt: 1, attemptOwner: "owner-1" };
    const claim = { attempt: 2, attemptOwner: "owner-2" };

    expect(await second.calls.saveIfAbsent(key, intentOf(key))).toBe(false);
    expect(await second.calls.markPending(key, failed, claim)).toBe(false);
    expect(await second.calls.findByKey(key)).toMatchObject({ ...failed, undoBegunBy: BY });
  },
};

const replayOfRefundedByAnotherStep: OutboundCallCase = {
  name: "#1621: a replay of a refunded call by another step or visit is refused",
  run: async ({ first, second }) => {
    const key = businessKeyOf(await leaseOf(first, "execution-1"));
    const other = businessKeyOf(await leaseOf(second, "execution-2"));
    const ownVisit = effectKeyForTesting(key, {
      origin: { executionId: "execution-1", nodeId: "other-step", visitNumber: 1 },
    });
    await recorded(first, key);
    await first.calls.markCompleted(key, "owner-1", '{"receipt":"r1"}', null);
    await first.calls.markUndoBegun(key, REQUEST);
    const completed = { status: OutboundCallStatus.Completed, attempt: 1, attemptOwner: "owner-1" };
    const claim = { attempt: 2, attemptOwner: "owner-2" };

    expect(await second.calls.relyOn(other, {})).toEqual({ reliance: Reliance.Undone });
    expect(await first.calls.relyOn(ownVisit, { isOwnExecution: true })).toEqual({
      reliance: Reliance.Undone,
    });
    expect(await second.calls.saveIfAbsent(other, intentOf(other))).toBe(false);
    expect(await second.calls.markPending(other, completed, claim)).toBe(false);
    expect(await second.calls.findByKey(other)).toMatchObject({
      ...completed,
      undoState: EffectUndoState.Begun,
      undoBegunBy: BY,
    });
  },
};

const settleKeepsUndoMark: OutboundCallCase = {
  name: "#1621 / #1843: settle never clears or changes an undo mark or who relies on the call",
  run: async ({ first, second }) => {
    const key = businessKeyOf(await leaseOf(first, "execution-1"));
    const other = businessKeyOf(await leaseOf(second, "execution-2"));
    await recorded(first, key);
    await first.calls.markCompleted(key, "owner-1", '{"receipt":"r1"}', null);
    expect(await second.calls.relyOn(other, {})).toMatchObject({ reliance: Reliance.Relied });
    expect(await first.calls.markUndoBegun(key, REQUEST)).toMatchObject({
      mark: UndoMark.ReliedOn,
    });
    const before = await first.calls.findByKey(key);
    expect(before?.undoState).toBe(EffectUndoState.Refused);
    expect(before?.reliedBy?.executions.map((one) => one.executionId)).toEqual(["execution-2"]);
    const expected = { status: OutboundCallStatus.Completed, attempt: 1, attemptOwner: "owner-1" };
    const isSettled = await first.calls.settle({
      tenantId: key.tenantId,
      idempotencyKey: String(before?.idempotencyKey),
      expected,
      ending: { status: OutboundCallStatus.Completed, result: '{"receipt":"r2"}' },
      settlement: { outcome: "executed", settledAt: "2026-12-25T00:00:00.000Z" },
      expiresAt: null,
    });
    expect(isSettled).toBe(true);
    expect(await first.calls.findByKey(key)).toMatchObject({
      status: OutboundCallStatus.Completed,
      undoState: EffectUndoState.Refused,
      reliedBy: before?.reliedBy,
    });
  },
};

/** The undo cases of the outbound-call contract (#1621). */
export const outboundUndoCases = (): ContractGroup<OutboundCallTarget> => {
  const { title, cases } = undoMarkCases<OutboundCallTarget>({
    title: "a call",
    storeOf: (stores) => stores.calls,
    record: async (stores, key, expiresAt) => {
      await recorded(stores, key);
      await stores.calls.markCompleted(key, "owner-1", '{"receipt":"r1"}', expiresAt);
    },
    makerOf: () => "owner-1",
  });
  return {
    title,
    cases: [
      ...cases,
      pendingNotMarked,
      neverSentAgain,
      replayOfRefundedByAnotherStep,
      settleKeepsUndoMark,
    ],
  };
};
