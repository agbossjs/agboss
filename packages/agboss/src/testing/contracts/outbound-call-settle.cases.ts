import { expect } from "vitest";
import type { EffectKey } from "../../infrastructure/fenced-effect.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallSettlement,
  type OutboundCallSettling,
} from "../../infrastructure/outbound-call.repository.js";
import { hours, seconds } from "../../units/index.js";
import type { ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import { keyOf, leaseOf } from "./fenced-effect-data.js";
import {
  intentOf,
  recorded,
  type OutboundCallCase,
  type OutboundCallTarget,
} from "./outbound-call-data.js";
import { PENDING } from "./outbound-call-race.cases.js";

/**
 * The outbound-call contract's settlements (#1843): a call is found by the key it was sent with and
 * ended outside its lease, by an operator or by the late answer of its own attempt — a compare-and-set
 * on what the caller read, whatever became of the lease, which is neither checked nor changed.
 */

const FAILURE = { name: "SettledError", code: "settled", message: "it was not executed" };

const SETTLED: OutboundCallSettlement = {
  outcome: "not-executed",
  settledAt: "2026-01-01T00:00:00.000Z",
  actor: { id: "operator-1", orgId: "org-1" },
  reason: "the bank has no such payment",
};

/** An operator's "not-executed" of `key`'s first attempt, read while it was pending. */
export const settlingOf = (
  key: EffectKey,
  overrides: Partial<OutboundCallSettling> = {},
): OutboundCallSettling => ({
  tenantId: key.tenantId,
  idempotencyKey: intentOf(key).idempotencyKey,
  expected: PENDING,
  ending: { status: OutboundCallStatus.Failed, failure: FAILURE },
  settlement: SETTLED,
  expiresAt: null,
  ...overrides,
});

const sentBy = (stores: OutboundCallTarget, key: EffectKey, tenantId = key.tenantId) =>
  stores.calls.findByTenantIdAndIdempotencyKey(tenantId, intentOf(key).idempotencyKey);

const foundByItsKey: OutboundCallCase = {
  name: "#1843 findByTenantIdAndIdempotencyKey finds a call by the key it was sent with, on any instance; another tenant's and an unknown key: undefined",
  run: async ({ first, second }) => {
    const key = keyOf(await leaseOf(first));
    await recorded(first, key);

    expect(await sentBy(second, key)).toMatchObject({ name: "charge", ...PENDING, token: 1 });
    expect(await sentBy(second, key, "other")).toBeUndefined();
    expect(
      await second.calls.findByTenantIdAndIdempotencyKey("default", "never-sent"),
    ).toBeUndefined();
  },
};

const settledOnce: OutboundCallCase = {
  name: "#1843 settle of a pending call: true, ended now as given with who settled it and why, its attempt, token and lease as they were; again from the same read: false, unchanged",
  run: async ({ clock, first, second }) => {
    const lease = await leaseOf(first);
    const key = keyOf(lease);
    await recorded(first, key);
    await clock.advance(seconds(3));

    expect(await second.calls.settle(settlingOf(key))).toBe(true);
    const settled = await sentBy(first, key);
    const again = settlingOf(key, {
      ending: { status: OutboundCallStatus.Completed, result: '"other"' },
    });

    expect(await first.calls.settle(again)).toBe(false);
    expect(await sentBy(second, key)).toEqual(settled);
    expect(settled).toMatchObject({
      ...PENDING,
      status: OutboundCallStatus.Failed,
      failure: FAILURE,
      endedAt: clock.now().toISOString(),
      settlement: SETTLED,
      token: 1,
    });
    expect(await first.leases.renew(lease, hours(1))).toBe(hours(1));
  },
};

const STALE: readonly (readonly [string, Partial<OutboundCallSettling>])[] = [
  ["another status", { expected: { ...PENDING, status: OutboundCallStatus.Failed } }],
  ["another attempt", { expected: { ...PENDING, attempt: 2 } }],
  ["another attempt owner", { expected: { ...PENDING, attemptOwner: "owner-9" } }],
  ["a settlement it does not have", { expected: { ...PENDING, settledAs: "executed" } }],
  ["another tenant", { tenantId: "other" }],
  ["a key never sent", { idempotencyKey: "never-sent" }],
];

const staleRefused = ([what, overrides]: (typeof STALE)[number]): OutboundCallCase => ({
  name: `#1843 settle from a read with ${what}: false, the call unchanged`,
  run: async ({ first }) => {
    const key = keyOf(await leaseOf(first));
    await recorded(first, key);
    const before = await sentBy(first, key);

    expect(await first.calls.settle(settlingOf(key, overrides))).toBe(false);
    expect(await sentBy(first, key)).toEqual(before);
  },
});

const LEASE_ENDS: readonly (readonly [
  string,
  (stores: { first: OutboundCallTarget; second: OutboundCallTarget }) => Promise<unknown>,
])[] = [
  ["expired", () => Promise.resolve()],
  ["was taken over by another instance", ({ second }) => leaseOf(second)],
];

const settledWithoutLease = ([what, then]: (typeof LEASE_ENDS)[number]): OutboundCallCase => ({
  name: `#1843 settle after the call's lease ${what}: true, no lease is needed`,
  run: async ({ clock, first, second }) => {
    const key = keyOf(await leaseOf(first, "execution-1", seconds(30)));
    await recorded(first, key);
    await clock.advance(seconds(31));
    await then({ first, second });

    expect(await second.calls.settle(settlingOf(key))).toBe(true);
    expect(await sentBy(first, key)).toMatchObject({ status: OutboundCallStatus.Failed });
  },
});

const settledAfterRelease: OutboundCallCase = {
  name: "#1843 settle after the call's lease was released: true, no lease is needed",
  run: async ({ first, second }) => {
    const lease = await leaseOf(first);
    await recorded(first, keyOf(lease));
    await first.leases.release(lease);

    expect(await second.calls.settle(settlingOf(keyOf(lease)))).toBe(true);
  },
};

const correctedByItsAnswer: OutboundCallCase = {
  name: "#1843 a settled call takes the late answer of its own attempt, read with its settlement: Completed with the result, no failure left, the operator's word kept; read without it: false",
  run: async ({ first }) => {
    const key = keyOf(await leaseOf(first));
    await recorded(first, key);
    await first.calls.settle(settlingOf(key));
    const { settlement: _operator, ...answer } = settlingOf(key, {
      expected: { ...PENDING, status: OutboundCallStatus.Failed, settledAs: "not-executed" },
      ending: { status: OutboundCallStatus.Completed, result: '"receipt"' },
    });
    const unaware = { ...PENDING, status: OutboundCallStatus.Failed };

    expect(await first.calls.settle({ ...answer, expected: unaware })).toBe(false);
    expect(await first.calls.settle(answer)).toBe(true);

    const corrected = await sentBy(first, key);
    expect(corrected).toMatchObject({
      status: OutboundCallStatus.Completed,
      result: '"receipt"',
      settlement: SETTLED,
    });
    expect(corrected).not.toHaveProperty("failure");
  },
};

const newAttemptForgets: OutboundCallCase = {
  name: "#1843 a new attempt of a settled call is pending without the settlement, and the settled attempt's late answer changes nothing",
  run: async ({ first }) => {
    const key = keyOf(await leaseOf(first));
    await recorded(first, key);
    await first.calls.settle(settlingOf(key));
    const settled = { ...PENDING, status: OutboundCallStatus.Failed };

    expect(
      await first.calls.markPending(key, settled, { attempt: 2, attemptOwner: "owner-2" }),
    ).toBe(true);
    const next = await sentBy(first, key);

    expect(next).not.toHaveProperty("settlement");
    const late = settlingOf(key, { expected: { ...settled, settledAs: "not-executed" } });
    expect(await first.calls.settle(late)).toBe(false);
    expect(await sentBy(first, key)).toEqual(next);
  },
};

const expiresAsGiven: OutboundCallCase = {
  name: "#1843 a settled call is removed once its expiry has come, one settled without an expiry never",
  run: async ({ clock, first }) => {
    const lease = await leaseOf(first);
    const [kept, dropped] = [keyOf(lease, "kept"), keyOf(lease, "dropped")];
    await recorded(first, kept);
    await recorded(first, dropped);
    const expiresAt = new Date(clock.now().getTime() + seconds(10));
    await first.calls.settle(settlingOf(kept));
    await first.calls.settle(settlingOf(dropped, { expiresAt }));

    expect(await first.calls.deleteExpired(new Date(expiresAt.getTime() - 1))).toBe(0);
    expect(await first.calls.deleteExpired(expiresAt)).toBe(1);
    expect(await sentBy(first, dropped)).toBeUndefined();
    expect(await sentBy(first, kept)).toBeDefined();
  },
};

const pendingTooLong: OutboundCallCase = {
  name: "#1843 pendingSince counts the pending calls of every tenant whose current attempt started before the time, and gives the oldest; ended and younger ones are left out",
  run: async ({ clock, first, second }) => {
    const none = await first.calls.pendingSince(clock.now());
    const mine = await leaseOf(first);
    const other = await leaseOf(second, "execution-2", hours(1), "other");
    const [moved, ended] = [keyOf(mine, "moved"), keyOf(mine, "ended")];
    await recorded(first, moved);
    await recorded(first, ended);
    await first.calls.settle(settlingOf(ended));
    await clock.advance(seconds(5));
    await recorded(second, keyOf(other, "oldest"));
    await clock.advance(seconds(5));
    // the first recorded, sent again since: its age is the new attempt's
    await first.calls.markPending(moved, PENDING, { attempt: 2, attemptOwner: "owner-2" });
    const movedAt = clock.now();
    await clock.advance(seconds(5));
    await recorded(first, keyOf(mine, "young"));

    const stale = await first.calls.pendingSince(clock.now());

    expect(none).toEqual({ count: 0 });
    expect(stale.count).toBe(2);
    expect(stale.oldest).toMatchObject({ tenantId: "other", name: "oldest" });
    expect(await second.calls.pendingSince(movedAt)).toMatchObject({ count: 1 });
  },
};

/** The settlement cases. */
export const outboundSettleCases = (): ContractGroup<OutboundCallTarget> => ({
  title: "settlements",
  cases: [
    foundByItsKey,
    settledOnce,
    ...STALE.map(staleRefused),
    ...LEASE_ENDS.map(settledWithoutLease),
    settledAfterRelease,
    correctedByItsAnswer,
    newAttemptForgets,
    expiresAsGiven,
    pendingTooLong,
  ],
});

/** Round `round`'s key, its call recorded. */
async function pendingRound(
  stores: OutboundCallTarget,
  key: EffectKey,
  round: number,
): Promise<EffectKey> {
  const own = effectKeyForTesting(key, { name: `charge-${String(round)}` });
  await recorded(stores, own);
  return own;
}

/** What races an operator's settlement of a pending call: each may end it or move it on. */
const RIVALS: readonly (readonly [
  string,
  (stores: OutboundCallTarget, key: EffectKey) => Promise<boolean>,
])[] = [
  [
    "another operator's",
    ({ calls }, key) =>
      calls.settle(
        settlingOf(key, { ending: { status: OutboundCallStatus.Completed, result: '"r"' } }),
      ),
  ],
  [
    "the attempt's answer or a reconciliation (markCompleted)",
    ({ calls }, key) => calls.markCompleted(key, "owner-1", '"r"', null),
  ],
  [
    "the attempt's failure (markFailed)",
    ({ calls }, key) => calls.markFailed(key, "owner-1", { ...FAILURE, code: "declined" }, null),
  ],
  [
    "a new attempt (markPending)",
    ({ calls }, key) => calls.markPending(key, PENDING, { attempt: 2, attemptOwner: "owner-2" }),
  ],
];

const settleRaced = ([what, rival]: (typeof RIVALS)[number], rounds: number): OutboundCallCase => ({
  name: `#1843 settle racing ${what}, round after round: exactly one changes the call`,
  run: async ({ first, second }) => {
    const lease = await leaseOf(first);
    for (let round = 0; round < rounds; round += 1) {
      const key = await pendingRound(first, keyOf(lease), round);
      const settle = () => second.calls.settle(settlingOf(key));
      const race = () => rival(first, key);

      const [one, two] = await Promise.all(
        round % 2 === 0 ? [settle(), race()] : [race(), settle()],
      );

      const isSettled = round % 2 === 0 ? one : two;
      expect([one, two].filter(Boolean)).toHaveLength(1);
      const found = await sentBy(second, key);
      expect(found?.failure?.code === FAILURE.code).toBe(isSettled);
    }
  },
});

/** The settlement's races. */
export const outboundSettleRaceCases = (rounds: number): ContractGroup<OutboundCallTarget> => ({
  title: "a settlement's races",
  cases: RIVALS.map((rival) => settleRaced(rival, rounds)),
});
