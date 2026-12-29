import { expect } from "vitest";
import { BudgetScope } from "../../budgets/budget.js";
import {
  OutboundCallStatus,
  type OutboundCallCost,
  type OutboundCallSettling,
} from "../../infrastructure/outbound-call.repository.js";
import { hours } from "../../units/index.js";
import type { ContractGroup } from "./define.js";
import { keyOf, leaseOf } from "./fenced-effect-data.js";
import {
  intentOf,
  listedOf,
  ownAttemptOf,
  recorded,
  type OutboundCallCase,
  type OutboundCallTarget,
} from "./outbound-call-data.js";
import { PENDING } from "./outbound-call-race.cases.js";
import { FAILURE, sentBy, SETTLED, settlingOf } from "./outbound-call-settle-data.js";

/**
 * The outbound-call contract for `cost` (#1843): a call's declared price, deterministic ledger id,
 * service name and budget counters must survive every read, move, settlement, expiry-free listing
 * and transition verbatim — a store that drops or rejects `cost` loses price reservations and
 * fails to book the charge after a restart.
 */

const costOf = (executionId: string, name: string): OutboundCallCost => ({
  usd: 0.75,
  ledgerId: `outbound:${name}:price`,
  service: "outbound:payments",
  counters: [
    {
      budget: "tenant-daily-budget",
      scope: BudgetScope.Tenant,
      key: "default",
      period: "2026-01-01",
    },
    {
      budget: "exec-budget",
      scope: BudgetScope.Execution,
      key: executionId,
      period: "",
    },
  ],
});

async function expectCostInStatusAndTree(
  stores: OutboundCallTarget,
  key: Parameters<typeof intentOf>[0],
  status: OutboundCallStatus,
  cost: OutboundCallCost,
): Promise<void> {
  const tree = await stores.calls.findAllByTenantIdAndRootExecutionId(
    key.tenantId,
    key.leaseExecutionId,
  );
  expect(tree.find((c) => c.name === key.name)?.cost).toEqual(cost);
  const page = await listedOf(stores, status, key.tenantId);
  expect(page.find((c) => c.name === key.name)?.cost).toEqual(cost);
}

const costPreservedAcrossMovesAndSettlement: OutboundCallCase = {
  name: "#1843 cost comes back as saved through reads, markPending, settle (not-executed and late Completed) and listings",
  run: async ({ first, second }) => {
    const key = keyOf(await leaseOf(first, "exec-cost-1", hours(1)));
    const cost = costOf(key.leaseExecutionId, key.name);
    await recorded(first, key, { cost });

    expect((await ownAttemptOf(first, key))?.cost).toEqual(cost);
    expect((await second.calls.findByKey(key))?.cost).toEqual(cost);
    expect((await sentBy(second, key))?.cost).toEqual(cost);
    await expectCostInStatusAndTree(second, key, OutboundCallStatus.Pending, cost);

    expect(
      await second.calls.markPending(key, PENDING, { attempt: 2, attemptOwner: "owner-2" }),
    ).toBe(true);
    expect((await first.calls.findByKey(key))?.cost).toEqual(cost);
    expect((await sentBy(first, key))?.cost).toEqual(cost);

    const settledFailed: OutboundCallSettling = settlingOf(key, {
      expected: { status: OutboundCallStatus.Pending, attempt: 2, attemptOwner: "owner-2" },
    });
    expect(await second.calls.settle(settledFailed)).toBe(true);
    expect((await sentBy(first, key))?.cost).toEqual(cost);
    await expectCostInStatusAndTree(first, key, OutboundCallStatus.Failed, cost);

    const corrected: OutboundCallSettling = {
      tenantId: key.tenantId,
      idempotencyKey: intentOf(key).idempotencyKey,
      expected: {
        status: OutboundCallStatus.Failed,
        attempt: 2,
        attemptOwner: "owner-2",
        settledAs: SETTLED.outcome,
      },
      ending: { status: OutboundCallStatus.Completed, result: '{"paid":true}' },
      expiresAt: null,
    };
    expect(await first.calls.settle(corrected)).toBe(true);
    expect((await sentBy(second, key))?.cost).toEqual(cost);
    await expectCostInStatusAndTree(second, key, OutboundCallStatus.Completed, cost);
  },
};

const costPreservedAcrossMarkCompletedAndMarkFailed: OutboundCallCase = {
  name: "#1843 cost comes back as saved through markCompleted, markFailed and listings",
  run: async ({ first, second }) => {
    const lease = await leaseOf(first, "exec-cost-2", hours(1));
    const completedKey = keyOf(lease, "charge-ok");
    const failedKey = keyOf(lease, "charge-fail");
    const completedCost = costOf(completedKey.leaseExecutionId, completedKey.name);
    const failedCost = costOf(failedKey.leaseExecutionId, failedKey.name);

    await recorded(first, completedKey, {
      idempotencyKey: `${completedKey.idempotencyKey}:${completedKey.name}`,
      cost: completedCost,
    });
    await recorded(first, failedKey, {
      idempotencyKey: `${failedKey.idempotencyKey}:${failedKey.name}`,
      cost: failedCost,
    });

    expect(await first.calls.markCompleted(completedKey, "owner-1", '{"ok":true}', null)).toBe(
      true,
    );
    expect(await first.calls.markFailed(failedKey, "owner-1", FAILURE, null)).toBe(true);

    expect((await second.calls.findByKey(completedKey))?.cost).toEqual(completedCost);
    expect((await second.calls.findByKey(failedKey))?.cost).toEqual(failedCost);

    const completedList = await listedOf(second, OutboundCallStatus.Completed, lease.tenantId);
    expect(completedList.find((c) => c.name === completedKey.name)?.cost).toEqual(completedCost);
    const failedList = await listedOf(second, OutboundCallStatus.Failed, lease.tenantId);
    expect(failedList.find((c) => c.name === failedKey.name)?.cost).toEqual(failedCost);
    const byTree = await second.calls.findAllByTenantIdAndRootExecutionId(
      lease.tenantId,
      lease.rootExecutionId,
    );
    expect(byTree.find((c) => c.name === completedKey.name)?.cost).toEqual(completedCost);
    expect(byTree.find((c) => c.name === failedKey.name)?.cost).toEqual(failedCost);
  },
};

const costOfTheAttemptClaimed: OutboundCallCase = {
  name: "#1843 markPending writes the claim's cost over the recorded one, null takes it away, and one left out stays",
  run: async ({ first, second }) => {
    const key = keyOf(await leaseOf(first, "exec-cost-3", hours(1)));
    const before = costOf(key.leaseExecutionId, key.name);
    const next: OutboundCallCost = {
      ...before,
      usd: 1.25,
      counters: before.counters.map((counter) =>
        counter.scope === BudgetScope.Tenant ? { ...counter, period: "2026-01-02" } : counter,
      ),
    };
    await recorded(first, key, { cost: before });
    const pendingOn = async (cost: OutboundCallCost) =>
      (await second.calls.findAllPendingByCounters(cost.counters.slice(0, 1))).filter(
        ({ idempotencyKey }) => idempotencyKey === intentOf(key).idempotencyKey,
      );

    // a claim that is refused writes no cost
    const attemptOwner = "owner-2";
    const stale = { status: OutboundCallStatus.Failed, attempt: 1, attemptOwner: "owner-1" };
    expect(
      await first.calls.markPending(key, stale, { attempt: 2, attemptOwner, cost: next }),
    ).toBe(false);
    expect((await second.calls.findByKey(key))?.cost).toEqual(before);

    expect(
      await first.calls.markPending(key, PENDING, { attempt: 2, attemptOwner, cost: next }),
    ).toBe(true);
    expect((await sentBy(second, key))?.cost).toEqual(next);
    await expectCostInStatusAndTree(second, key, OutboundCallStatus.Pending, next);
    expect(await pendingOn(next)).toMatchObject([{ cost: next }]);
    expect(await pendingOn(before)).toEqual([]);

    const own = { status: OutboundCallStatus.Pending, attempt: 2, attemptOwner };
    expect(await first.calls.markPending(key, own, { attempt: 3, attemptOwner })).toBe(true);
    expect((await second.calls.findByKey(key))?.cost).toEqual(next);

    const third = { ...own, attempt: 3 };
    expect(
      await first.calls.markPending(key, third, { attempt: 4, attemptOwner, cost: null }),
    ).toBe(true);
    const unpriced = await second.calls.findByKey(key);
    expect(unpriced).toMatchObject({ attempt: 4 });
    expect(unpriced?.cost).toBeUndefined();
    expect(await pendingOn(next)).toEqual([]);

    // and a call without one takes one
    const fourth = { ...own, attempt: 4 };
    expect(
      await first.calls.markPending(key, fourth, { attempt: 5, attemptOwner, cost: before }),
    ).toBe(true);
    expect((await second.calls.findByKey(key))?.cost).toEqual(before);
  },
};

/** The declared-price reservation cases (#1843). */
export const outboundCostCases = (): ContractGroup<OutboundCallTarget> => ({
  title: "declared price (cost)",
  cases: [
    costPreservedAcrossMovesAndSettlement,
    costPreservedAcrossMarkCompletedAndMarkFailed,
    costOfTheAttemptClaimed,
  ],
});
