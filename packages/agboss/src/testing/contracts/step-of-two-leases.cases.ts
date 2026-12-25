import { expect } from "vitest";
import { OutboundCallLeaseState } from "../../infrastructure/execution-audit-log.repository.js";
import {
  IdempotencyRunStatus,
  type EffectKey,
} from "../../infrastructure/fenced-effect.repository.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call.repository.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import {
  keyOf,
  leaseOf,
  writing,
  type FencedEffectTarget,
  type WriteCount,
} from "./fenced-effect-data.js";
import {
  intentOf,
  listedOf,
  recorded,
  type OutboundCallCase,
  type OutboundCallTarget,
} from "./outbound-call-data.js";
import { inTurn, PENDING, ROUNDS } from "./outbound-call-race.cases.js";

/**
 * One step under two leases (#1868). The undo of a queued child's step begins under the child's lease and may end under the
 * root's: its call and its effect are the step's, whatever lease wrote them, so the second holder finds what the first left
 * and never makes a row of its own — not one after the other, and not at the same moment, where a unique index that includes
 * the lease scope lets both in.
 */

/** The undo of the step the child `execution-2` owns, round `round`, as every lease keys it. */
const undoOf = (round = 0): string => `execution-2:charge-action:${String(round + 1)}:compensation`;
const undoKey = (key: EffectKey, round = 0): EffectKey =>
  effectKeyForTesting(key, { idempotencyKey: undoOf(round), isCompensation: true });

const foundAcrossLeases: OutboundCallCase = {
  name: "#1868: a step's call recorded under one lease is found, moved and ended under another; no second intent is made",
  run: async ({ first, second }) => {
    const child = undoKey(keyOf(await leaseOf(first, "execution-2")));
    const root = undoKey(keyOf(await leaseOf(second, "execution-1")));
    await recorded(first, child);

    expect(await second.calls.findByKey(root)).toMatchObject(PENDING);
    expect(await second.calls.saveIfAbsent(root, intentOf(root))).toBe(false);
    const claim = { attempt: 2, attemptOwner: "owner-2" };
    expect(await second.calls.markPending(root, PENDING, claim)).toBe(true);
    // the first holder's attempt is over: its answer changes nothing
    expect(await first.calls.markCompleted(child, "owner-1", '"late"', null)).toBe(false);
    expect(await second.calls.markCompleted(root, "owner-2", '"r"', null)).toBe(true);

    expect(await first.calls.findByKey(child)).toMatchObject({
      ...{ status: OutboundCallStatus.Completed, result: '"r"' },
      ...{ attemptOwner: "owner-2", leaseExecutionId: "execution-1" },
    });
    expect(await listedOf(first, OutboundCallStatus.Pending)).toEqual([]);
    expect(await listedOf(first, OutboundCallStatus.Completed)).toHaveLength(1);
  },
};

const savesRacedAcrossLeases: OutboundCallCase = {
  name: "#1868: two leases on two instances recording one step's call at the same moment, round after round: exactly one intent",
  run: async ({ first, second }) => {
    const child = keyOf(await leaseOf(first, "execution-2"));
    const root = keyOf(await leaseOf(second, "execution-1"));
    for (let round = 0; round < ROUNDS; round += 1) {
      const [one, other] = [undoKey(child, round), undoKey(root, round)];
      const saves = await inTurn(
        round,
        () => first.calls.saveIfAbsent(one, intentOf(one, { attemptOwner: "a" })),
        () => second.calls.saveIfAbsent(other, intentOf(other, { attemptOwner: "b" })),
      );

      expect(saves.filter(Boolean)).toHaveLength(1);
      // both holders read the one that won
      const winner = { attemptOwner: saves[0] === true ? "a" : "b" };
      expect(await first.calls.findByKey(one)).toMatchObject(winner);
      expect(await second.calls.findByKey(other)).toMatchObject(winner);
    }
    expect(await listedOf(first)).toHaveLength(ROUNDS);
  },
};

const supersededLeaseEnded: OutboundCallCase = {
  name: "#1868: pending under a lease taken at the next token and retired: that lease is Ended, and the call is claimed under another",
  run: async ({ first, second }) => {
    const lost = await leaseOf(first, "execution-2");
    await recorded(first, undoKey(keyOf(lost)));
    const at = { tenantId: "default", leaseExecutionId: "execution-2", token: lost.token };
    expect(await second.calls.leaseStateOf(at)).toBe(OutboundCallLeaseState.Live);
    await first.leases.release(lost);
    const taken = await leaseOf(second, "execution-2");
    expect(taken.token).toBe(lost.token + 1);
    // judged by its token, not by whether the scope has a lease
    expect(await second.calls.leaseStateOf(at)).toBe(OutboundCallLeaseState.Ended);
    await second.leases.release(taken);
    expect(await second.calls.leaseStateOf(at)).toBe(OutboundCallLeaseState.Ended);

    const root = undoKey(keyOf(await leaseOf(second, "execution-1")));
    expect(await second.calls.findByKey(root)).toMatchObject({ ...PENDING, token: lost.token });
    const claim = { attempt: 2, attemptOwner: "owner-2" };
    expect(await second.calls.markPending(root, PENDING, claim)).toBe(true);
  },
};

const attemptRead: OutboundCallCase = {
  name: "#1868: findByKeyAndAttemptOwner reads the intent that attempt owns, and none for another owner",
  run: async ({ first }) => {
    const key = undoKey(keyOf(await leaseOf(first, "execution-2")));
    await recorded(first, key);
    expect(await first.calls.findByKeyAndAttemptOwner(key, "owner-1")).toMatchObject(PENDING);
    expect(await first.calls.findByKeyAndAttemptOwner(key, "owner-2")).toBeUndefined();
  },
};

/** What tells one step's call from another's: the visit of a loop, the tool call, the execution, the name, the tenant. */
const callsApart: OutboundCallCase = {
  name: "#1868: another visit of the step, another execution, the step and its undo, another name or tenant: each its own intent",
  run: async ({ first }) => {
    const key = keyOf(await leaseOf(first, "execution-2"));
    const other = keyOf(await leaseOf(first, "execution-2", undefined, "tenant-2"));
    const apart = [
      ...["execution-2:charge-action:1", "execution-2:charge-action:2", undoOf(0), undoOf(1)],
      ...["execution-2:charge-action:1:0", "execution-3:charge-action:1"],
    ].map((idempotencyKey) => effectKeyForTesting(key, { idempotencyKey }));
    apart.push(effectKeyForTesting(key, { name: "notify" }), other);

    for (const one of apart) await recorded(first, one);

    expect(await listedOf(first)).toHaveLength(apart.length - 1);
    expect(await listedOf(first, OutboundCallStatus.Pending, "tenant-2")).toHaveLength(1);
  },
};

/** The outbound calls of one step under two leases. */
export const outboundTwoLeasesCases = (): ContractGroup<OutboundCallTarget> => ({
  title: "one step under two leases",
  isFencing: true,
  cases: [
    ...[foundAcrossLeases, savesRacedAcrossLeases, supersededLeaseEnded],
    ...[attemptRead, callsApart],
  ],
});

type EffectCase = ContractCase<FencedEffectTarget>;

const effectReplayedAcrossLeases = (): EffectCase => ({
  name: "#1868: a step's effect written under one lease is replayed under another, never written again",
  run: async ({ first, second }) => {
    const count: WriteCount = { runs: 0 };
    const child = undoKey(keyOf(await leaseOf(first, "execution-2")));
    const root = undoKey(keyOf(await leaseOf(second, "execution-1")));
    await first.effects.runOnce(child, writing(first.rows, "a", count));

    const replayed = await second.effects.runOnce(root, writing(second.rows, "b", count));

    expect(replayed).toMatchObject({
      status: IdempotencyRunStatus.Replayed,
      result: { receipt: "a" },
    });
    expect(count.runs).toBe(1);
    expect(await second.rows.committed()).toEqual(["a"]);
  },
});

const effectsRacedAcrossLeases = (): EffectCase => ({
  name: "#1868: two leases on two instances running one step's effect at the same moment, round after round: written once",
  run: async ({ first, second }) => {
    const count: WriteCount = { runs: 0 };
    const child = keyOf(await leaseOf(first, "execution-2"));
    const root = keyOf(await leaseOf(second, "execution-1"));
    for (let round = 0; round < ROUNDS; round += 1) {
      const row = `row-${String(round)}`;
      const outcomes = await inTurn(
        round,
        () => first.effects.runOnce(undoKey(child, round), writing(first.rows, row, count)),
        () => second.effects.runOnce(undoKey(root, round), writing(second.rows, row, count)),
      );
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
        IdempotencyRunStatus.Ran,
        IdempotencyRunStatus.Replayed,
      ]);
    }
    expect(await first.rows.committed()).toHaveLength(ROUNDS);
  },
});

/** The fenced effects of one step under two leases. */
export const effectTwoLeasesCases = (): ContractGroup<FencedEffectTarget> => ({
  title: "one step under two leases",
  cases: [effectReplayedAcrossLeases(), effectsRacedAcrossLeases()],
});
