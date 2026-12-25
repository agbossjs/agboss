import { expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import { queuedChild } from "./queued-child.js";
import { queuedRoot } from "./queued-root.js";
import { makeLog, readActiveTenantsGauge, type SplitQueueEnv } from "./split-queues-helpers.js";

const CASE_12 = async ({ stores, clock }: SplitQueueEnv): Promise<void> => {
  for (const [t, id] of [
    ["A", "r1"],
    ["B", "r2"],
    ["Z", "r-done"],
  ] as const)
    await stores.rootQueue.enqueue(queuedRoot(id, { tenantId: t, queuedAt: clock.now() }));
  // Claim r2 (so B is `Running`) and complete r-done (so Z is terminal and must not count).
  for (const [t, id] of [
    ["B", "r2"],
    ["Z", "r-done"],
  ] as const) {
    await stores.rootQueue.claimNextQueued();
    if (t === "Z")
      await stores.rootQueue.completeByTenantIdAndExecutionId(
        t,
        id,
        ExecutionRecordStatus.Answered,
      );
  }
  for (const [t, id] of [
    ["C", "c1"],
    ["D", "c2"],
  ] as const)
    await stores.childQueue.saveIfAbsent(
      queuedChild(id, { tenantId: t, rootExecutionId: id, queuedAt: clock.now() }),
    );
  await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
  expect(
    await readActiveTenantsGauge(stores.rootQueue, stores.childQueue, clock, makeLog().log),
  ).toBe(4);
};

const CASE_13 = async ({ stores, clock }: SplitQueueEnv): Promise<void> => {
  for (const [t, id] of [
    ["A", "r1"],
    ["B", "r2"],
  ] as const)
    await stores.rootQueue.enqueue(queuedRoot(id, { tenantId: t, queuedAt: clock.now() }));
  for (const [t, id] of [
    ["B", "c1"],
    ["C", "c2"],
  ] as const)
    await stores.childQueue.saveIfAbsent(
      queuedChild(id, { tenantId: t, rootExecutionId: id, queuedAt: clock.now() }),
    );
  expect(
    await readActiveTenantsGauge(stores.rootQueue, stores.childQueue, clock, makeLog().log),
  ).toBe(3);
};

const CASE_14 = async ({ stores, clock }: SplitQueueEnv): Promise<void> => {
  const secretTenants = [
    "tenant-alpha",
    "tenant-bravo",
    "tenant-charlie",
    "tenant-delta",
    "tenant-echo",
    "tenant-foxtrot",
  ];
  for (const [i, t] of secretTenants.entries()) {
    if (i < 3)
      await stores.rootQueue.enqueue(
        queuedRoot(`r-${String(i)}`, { tenantId: t, queuedAt: clock.now() }),
      );
    else
      await stores.childQueue.saveIfAbsent(
        queuedChild(`c-${String(i)}`, {
          tenantId: t,
          rootExecutionId: `r-${String(i)}`,
          queuedAt: clock.now(),
        }),
      );
  }
  const okLog = makeLog();
  expect(
    await readActiveTenantsGauge(stores.rootQueue, stores.childQueue, clock, okLog.log, {
      pageSize: 2,
      maxTenants: 100,
    }),
  ).toBe(6);
  expect(okLog.entries).toEqual([]);
  const capLog = makeLog();
  const truncated = await readActiveTenantsGauge(
    stores.rootQueue,
    stores.childQueue,
    clock,
    capLog.log,
    {
      pageSize: 2,
      maxTenants: 2,
    },
  );
  expect(truncated).toBeGreaterThanOrEqual(2);
  expect(capLog.entries.filter((e) => e.code === "metrics.active-tenants-truncated")).toHaveLength(
    1,
  );
  const serialized = JSON.stringify(capLog.entries);
  for (const t of secretTenants) expect(serialized).not.toContain(t);
};

const CASES: readonly (readonly [string, (env: SplitQueueEnv) => Promise<void>])[] = [
  [
    "case 12: disjoint tenants — queued & running rows count (terminal excluded), observes 4",
    CASE_12,
  ],
  [
    "case 13: overlapping tenants — {A, B} in DB roots and {B, C} in child queue observes 3",
    CASE_13,
  ],
  [
    "case 14: pagination & cap — multi-page on both queues returns exact 6; truncation warns once and leaks no tenant id",
    CASE_14,
  ],
];

/** Registers cases 12–14: cross-backend `countActiveTenants` bounded paged union. */
export function registerSplitTenantsCases(getEnv: () => SplitQueueEnv): void {
  for (const [name, run] of CASES) it(name, () => run(getEnv()));
}
