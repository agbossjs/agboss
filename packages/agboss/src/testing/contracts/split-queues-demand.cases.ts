import { expect, it } from "vitest";
import { InterruptMode } from "../../app/interrupt-types.js";
import { clusterDemandOf } from "../../application/cluster-demand.js";
import { StoreErrorKind } from "../../core/error-families/store-errors.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { seconds } from "../../units/index.js";
import { queuedChild } from "./queued-child.js";
import { refuseRoot, seedCase2Roots } from "./split-queues-demand-seed.js";
import { makeLog, seedRoot, withoutMethod, type SplitQueueEnv } from "./split-queues-helpers.js";

const CASE_1 = async ({ stores, clock, demandOf }: SplitQueueEnv): Promise<void> => {
  for (const id of ["active", "erased", "paused", "held", "refused", "ending"]) {
    await seedRoot(stores, { runId: id });
    await stores.childQueue.saveIfAbsent(
      queuedChild(`c-${id}`, { tenantId: "default", rootExecutionId: id, queuedAt: clock.now() }),
    );
  }
  await stores.leases.markErased({ tenantId: "default", rootExecutionId: "erased" });
  await stores.leases.requestPause(
    { tenantId: "default", rootExecutionId: "paused" },
    { mode: InterruptMode.Immediate, reason: "op" },
  );
  await stores.leases.raiseFrameworkHold(
    { tenantId: "default", rootExecutionId: "held" },
    { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "b1" },
  );
  await stores.leases.requestPause(
    { tenantId: "default", rootExecutionId: "ending" },
    { mode: InterruptMode.Immediate, reason: "op" },
  );
  await stores.leases.requestCancel({ tenantId: "default", rootExecutionId: "ending" });
  await refuseRoot(stores, "refused");
  expect((await demandOf()).queuedChildren).toBe(3);
};

const CASE_2 = async (env: SplitQueueEnv): Promise<void> => {
  const { stores, childLeases, clock, demandOf } = env;
  await seedCase2Roots(env);
  for (const id of ["r-lr-dc", "r-paused", "r-held", "r-refused", "r-retired", "r-mirrored"])
    await stores.leases.acquire("default", id, seconds(60));
  // Refuse after acquiring the root lease so the refusal version matches the current lease epoch.
  await refuseRoot(stores, "r-refused");
  for (const id of ["r-dr-lc", "r-both"]) await stores.leases.acquire("default", id, seconds(5));
  for (const id of ["c-r-lr-dc", "c-r-both"]) {
    await childLeases.acquire("default", id, seconds(5));
    if (childLeases !== stores.leases) await stores.leases.acquire("default", id, seconds(5));
  }
  await childLeases.acquire("default", "c-r-dr-lc", seconds(60));
  if (childLeases !== stores.leases)
    await stores.leases.acquire("default", "c-r-dr-lc", seconds(60));
  // Retired child lease (released = 3) must never count as dead work.
  const retLease = await stores.leases.acquire("default", "c-r-retired", seconds(60));
  if (retLease !== undefined) await stores.leases.retire(retLease);
  // Mirrored child lease is live in stores.leases (not dead).
  await stores.leases.acquire("default", "c-r-mirrored", seconds(60));
  await clock.advance(seconds(10));
  const demand = await demandOf();
  expect(demand.unleasedRunningChildren).toBe(2);
  expect(demand.unleasedRunningRoots).toBe(2);
};

const CASE_3 = async ({ stores, clock, demandOf }: SplitQueueEnv): Promise<void> => {
  await seedRoot(stores, { runId: "r1", workflow: "order-workflow" });
  await seedRoot(stores, { runId: "r2", workflow: "billing-workflow" });
  await seedRoot(stores, { runId: "r3", workflow: "order-workflow" });
  for (const [id, root, buildId] of [
    ["q1", "r1", "build-a"],
    ["q2", "r2", "build-a"],
    ["q3", "r3", "build-b"],
  ] as const) {
    await stores.childQueue.saveIfAbsent(
      queuedChild(id, {
        tenantId: "default",
        rootExecutionId: root,
        buildId,
        queuedAt: clock.now(),
      }),
    );
  }
  for (const [id, root, buildId] of [
    ["u1", "r1", "build-a"],
    ["u2", "r2", "build-a"],
    ["u3", "r3", "build-b"],
  ] as const) {
    await stores.childQueue.saveIfAbsent(
      queuedChild(id, {
        tenantId: "default",
        rootExecutionId: root,
        buildId,
        depth: 3,
        queuedAt: clock.now(),
      }),
    );
    await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
  }
  const filtered = await demandOf({ buildId: "build-a", workflows: ["order-workflow"] });
  expect(filtered.queuedChildren).toBe(1);
  expect(filtered.unleasedRunningChildren).toBe(1);
};

const CASE_4 = async ({ stores, clock, demandOf }: SplitQueueEnv): Promise<void> => {
  const roots = [
    ["t-a", "r1"],
    ["t-b", "r1"],
    ["t-b", "r2"],
    ["t-c", "r1"],
    ["t-d", "r1"],
  ] as const;
  for (const [tenantId, id] of roots) {
    await seedRoot(stores, { tenantId, runId: id });
    await stores.childQueue.saveIfAbsent(
      queuedChild(`c-${tenantId}-${id}`, { tenantId, rootExecutionId: id, queuedAt: clock.now() }),
    );
  }
  const seen: string[] = [];
  let after: string | undefined;
  let lastPageHasCursor = true;
  for (let i = 0; i < 4; i += 1) {
    const page = await stores.childQueue.listDemandByRoot?.(
      {},
      { limit: 2, ...(after === undefined ? {} : { after }) },
    );
    seen.push(...(page?.items.map((x) => `${x.tenantId}:${x.rootExecutionId}`) ?? []));
    lastPageHasCursor = page?.nextCursor !== undefined;
    if (page?.nextCursor === undefined) break;
    after = page.nextCursor;
  }
  expect(seen).toEqual(["t-a:r1", "t-b:r1", "t-b:r2", "t-c:r1", "t-d:r1"]);
  expect(lastPageHasCursor).toBe(false);
  const paged = await demandOf({}, { childDemandPageSize: 2, childDemandMaxRoots: 100 });
  const single = await demandOf({}, { childDemandPageSize: 100, childDemandMaxRoots: 100 });
  expect(paged.queuedChildren).toBe(5);
  expect(paged).toEqual(single);
  expect(paged.isTruncated).toBeUndefined();
};

const CASE_5 = async ({ stores, clock, demandOf }: SplitQueueEnv): Promise<void> => {
  for (const id of ["r-a", "r-b", "r-c"]) {
    await seedRoot(stores, { runId: id });
    await stores.leases.acquire("default", id, seconds(60));
    await stores.childQueue.saveIfAbsent(
      queuedChild(`c-${id}`, { tenantId: "default", rootExecutionId: id, queuedAt: clock.now() }),
    );
  }
  for (const id of ["r-a", "r-b"]) {
    await stores.leases.requestPause(
      { tenantId: "default", rootExecutionId: id },
      { mode: InterruptMode.Immediate, reason: "op" },
    );
  }
  const { log, entries } = makeLog();
  const zero = await demandOf({}, { childDemandPageSize: 2, childDemandMaxRoots: 2 }, log);
  expect(zero.isTruncated).toBe(true);
  expect(zero.queuedChildren).toBe(0);
  expect(zero.totalWakeDemand).toBe(1);
  expect(
    entries.some((e) => e.level === "warn" && e.code === "metrics.wake-demand-truncated"),
  ).toBe(true);
  await stores.leases.unpause({ tenantId: "default", rootExecutionId: "r-a" });
  const pos = await demandOf({}, { childDemandPageSize: 2, childDemandMaxRoots: 2 });
  expect(pos.isTruncated).toBe(true);
  expect(pos.queuedChildren).toBe(1);
  expect(pos.totalWakeDemand).toBe(1);
};

const CASE_6 = async ({ stores, clock }: SplitQueueEnv): Promise<void> => {
  const brokenRecords = withoutMethod(stores.records, "filterChildDemandRoots");
  await expect(
    clusterDemandOf({ ...stores, executionLeases: stores.leases, records: brokenRecords, clock }),
  ).rejects.toMatchObject({ kind: StoreErrorKind.DeploymentUnsupported });
};

const CASES: readonly (readonly [string, (env: SplitQueueEnv) => Promise<void>])[] = [
  [
    "case 1: filtering — active, ending, and root-refused queued children count; erased, paused, and held roots return 0",
    CASE_1,
  ],
  [
    "case 2: unleased running children — live/dead/retired/mirrored child leases and paused/held/refused/erased/terminal roots",
    CASE_2,
  ],
  [
    "case 3: query filters — buildId and workflows filter both queued and unleased running children",
    CASE_3,
  ],
  [
    "case 4: pagination — ordered multi-tenant pages omit nextCursor on the final page and match single-page totals",
    CASE_4,
  ],
  [
    "case 5: truncation fail-closed — reports exact sum (1) when wakeable prefix exists, and 1 (never 0) when prefix sums to 0",
    CASE_5,
  ],
  ["case 6: missing DB filter — rejects with StoreError.DeploymentUnsupported", CASE_6],
];

/** Registers cases 1–6: cross-backend `countDemand` (`listDemandByRoot` + `filterChildDemandRoots`). */
export function registerSplitDemandCases(getEnv: () => SplitQueueEnv): void {
  for (const [name, run] of CASES) it(name, () => run(getEnv()));
}
