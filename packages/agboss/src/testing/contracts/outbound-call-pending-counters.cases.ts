import { expect } from "vitest";
import { BudgetScope } from "../../budgets/budget.js";
import type { CostCounter } from "../../infrastructure/cost-ledger.repository.js";
import { ErasureKind, isErasable } from "../../infrastructure/execution-erasure.js";
import type {
  OutboundCallCost,
  PendingCallCost,
} from "../../infrastructure/outbound-call.repository.js";
import { hours } from "../../units/index.js";
import type { ContractGroup } from "./define.js";
import { keyOf, leaseOf } from "./fenced-effect-data.js";
import { recorded, type OutboundCallCase, type OutboundCallTarget } from "./outbound-call-data.js";
import { FAILURE } from "./outbound-call-settle-data.js";

const APP_COUNTER: CostCounter = {
  budget: "app-daily-budget",
  scope: BudgetScope.Application,
  key: "my-app",
  period: "2026-01-02",
};

const APP_COUNTER_TWO: CostCounter = {
  budget: "app-monthly-budget",
  scope: BudgetScope.Application,
  key: "my-app",
  period: "2026-01-01",
};

const costWith = (
  usd: number,
  ledgerId: string,
  counters: readonly CostCounter[],
): OutboundCallCost => ({ usd, ledgerId, service: "outbound:payments", counters });

const byTenantAndKey = (items: readonly PendingCallCost[]) =>
  [...items].sort((left, right) =>
    `${left.tenantId}\u0000${left.idempotencyKey}`.localeCompare(
      `${right.tenantId}\u0000${right.idempotencyKey}`,
    ),
  );

async function seedMismatches(
  stores: OutboundCallTarget,
  lease: Awaited<ReturnType<typeof leaseOf>>,
): Promise<void> {
  const variants: readonly [string, CostCounter][] = [
    ["period", { ...APP_COUNTER, period: "2026-01-01" }],
    ["budget", { ...APP_COUNTER, budget: "other-budget" }],
    ["scope", { ...APP_COUNTER, scope: BudgetScope.Tenant }],
    ["key", { ...APP_COUNTER, key: "other-app" }],
  ];
  for (const [tag, counter] of variants) {
    const key = keyOf(lease, `charge-${tag}`, `${tag}-key`);
    await recorded(stores, key, {
      idempotencyKey: `${tag}-key`,
      cost: costWith(2.5, `outbound:${tag}:price`, [counter]),
    });
  }
}

const pendingByCountersMatchesEveryTenantOnce: OutboundCallCase = {
  name: "#1843 findAllPendingByCounters returns every matching pending non-erased call across tenants, once each",
  run: async ({ first, second }) => {
    expect(await first.calls.findAllPendingByCounters([])).toEqual([]);

    const leaseA = await leaseOf(first, "exec-pending-a", hours(1), "tenant-a");
    const leaseB = await leaseOf(first, "exec-pending-b", hours(1), "tenant-b");
    const costA = costWith(1.25, "outbound:a:price", [APP_COUNTER, APP_COUNTER_TWO]);
    const costB = costWith(2.5, "outbound:b:price", [APP_COUNTER]);

    const keyA = keyOf(leaseA, "charge-a", "same-key");
    const keyB = keyOf(leaseB, "charge-b", "same-key");
    const keyDone = keyOf(leaseA, "charge-done", "done-key");
    const keyFail = keyOf(leaseA, "charge-fail", "fail-key");
    const keyNoCost = keyOf(leaseA, "charge-free", "free-key");

    await recorded(first, keyA, { idempotencyKey: "same-key", cost: costA });
    await recorded(first, keyB, { idempotencyKey: "same-key", cost: costB });
    await recorded(first, keyDone, { idempotencyKey: "done-key", cost: costA });
    await recorded(first, keyFail, { idempotencyKey: "fail-key", cost: costA });
    await recorded(first, keyNoCost, { idempotencyKey: "free-key" });
    await seedMismatches(first, leaseB);

    expect(await first.calls.markCompleted(keyDone, "owner-1", '{"ok":true}', null)).toBe(true);
    expect(await first.calls.markFailed(keyFail, "owner-1", FAILURE, null)).toBe(true);

    const found = await second.calls.findAllPendingByCounters([APP_COUNTER, APP_COUNTER_TWO]);
    expect(byTenantAndKey(found)).toEqual(
      byTenantAndKey([
        { tenantId: "tenant-a", idempotencyKey: "same-key", cost: costA },
        { tenantId: "tenant-b", idempotencyKey: "same-key", cost: costB },
      ]),
    );
    // matches when at least one counter of a call overlaps the queried counters (not every)
    const partial = await second.calls.findAllPendingByCounters([APP_COUNTER]);
    expect(byTenantAndKey(partial)).toEqual(
      byTenantAndKey([
        { tenantId: "tenant-a", idempotencyKey: "same-key", cost: costA },
        { tenantId: "tenant-b", idempotencyKey: "same-key", cost: costB },
      ]),
    );
  },
};

const pendingByCountersOmitsErasedCalls: OutboundCallCase = {
  name: "#1843 findAllPendingByCounters omits erased pending calls",
  run: async ({ first, second }) => {
    const lease = await leaseOf(first, "exec-pending-erased", hours(1), "tenant-erased");
    const cost = costWith(3, "outbound:erased:price", [APP_COUNTER]);
    await recorded(first, keyOf(lease, "charge-erased", "erased-key"), {
      idempotencyKey: "erased-key",
      cost,
    });
    if (isErasable(first.calls)) {
      await first.calls.eraseData({
        scope: { kind: ErasureKind.Tenant, tenantId: "tenant-erased" },
        keys: () => Promise.resolve({ roots: [], threads: [] }),
      });
    }
    const found = await second.calls.findAllPendingByCounters([APP_COUNTER]);
    expect(found).toEqual(
      isErasable(first.calls)
        ? []
        : [{ tenantId: "tenant-erased", idempotencyKey: "erased-key", cost }],
    );
  },
};

/** The cross-tenant pending counter lookup cases (#1843). */
export const outboundPendingCounterCases = (): ContractGroup<OutboundCallTarget> => ({
  title: "pending calls by counters",
  cases: [pendingByCountersMatchesEveryTenantOnce, pendingByCountersOmitsErasedCalls],
});
