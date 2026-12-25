import { expect, it } from "vitest";
import { EXECUTION_LEASE } from "../../app/lease-fence.js";
import { StoreErrorKind } from "../../core/error-families/store-errors.js";
import { ChildPlacement } from "../../flow/child-placement.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { seconds } from "../../units/index.js";
import { queuedChild } from "./queued-child.js";
import { queuedRoot } from "./queued-root.js";
import { withoutMethod, type SplitQueueEnv } from "./split-queues-helpers.js";

const claimRoot = (env: SplitQueueEnv, fairness: ReturnType<SplitQueueEnv["makeFairness"]>) =>
  fairness.claimed("root", (f) => env.stores.rootQueue.claimNextQueued(undefined, undefined, f));
const claimChild = (env: SplitQueueEnv, fairness: ReturnType<SplitQueueEnv["makeFairness"]>) =>
  fairness.claimed("child", (f) =>
    env.stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc(undefined, f),
  );

const CASE_7 = async (env: SplitQueueEnv): Promise<void> => {
  const { stores, clock, makeFairness } = env;
  for (const id of ["r1", "r2"])
    await stores.rootQueue.enqueue(queuedRoot(id, { tenantId: "t1", queuedAt: clock.now() }));
  for (const id of ["c1", "c2"])
    await stores.childQueue.saveIfAbsent(
      queuedChild(id, { tenantId: "t1", rootExecutionId: "r1", queuedAt: clock.now() }),
    );
  await stores.childQueue.saveIfAbsent(
    queuedChild("iso-1", {
      tenantId: "t1",
      rootExecutionId: "r1",
      placement: ChildPlacement.IsolatedWorker,
      queuedAt: clock.now(),
    }),
  );
  const f = makeFairness({
    balancing: QueueBalancingStrategy.TenantRoundRobin,
    maxConcurrentPerTenant: 2,
  });
  expect((await claimRoot(env, f))?.executionId).toBe("r1");
  expect((await claimChild(env, f))?.executionId).toBe("c1");
  expect(await claimRoot(env, f)).toBeUndefined();
  expect(await claimChild(env, f)).toBeUndefined();
  const childAsk = await f.claimFor("child");
  expect(await stores.childQueue.findQueuedIsolatedWorkerChildren(10, undefined, childAsk)).toEqual(
    [],
  );
  expect(
    await stores.childQueue.claimIsolatedWorkerByTenantIdAndExecutionId(
      "t1",
      "iso-1",
      undefined,
      childAsk,
    ),
  ).toBeUndefined();
};

const CASE_8 = async (env: SplitQueueEnv): Promise<void> => {
  const { stores, childLeases, clock, makeFairness } = env;
  await stores.rootQueue.enqueue(queuedRoot("r1", { tenantId: "t1", queuedAt: clock.now() }));
  await stores.childQueue.saveIfAbsent(
    queuedChild("c1", { tenantId: "t1", rootExecutionId: "r1", queuedAt: clock.now() }),
  );
  const f = makeFairness({
    balancing: QueueBalancingStrategy.TenantRoundRobin,
    maxConcurrentPerTenant: 1,
  });
  expect(await claimRoot(env, f)).toBeDefined();
  expect(await claimChild(env, f)).toBeUndefined();
  await stores.rootQueue.markWaitingForChildren?.("t1", "r1", true, 1);
  expect((await claimChild(env, f))?.executionId).toBe("c1");
  await stores.childQueue.markWaitingForChildren?.("t1", "c1", true, 1);
  expect(await stores.childQueue.activeCountsByTenant?.()).toEqual(new Map());
  // Expired lease drops out of `activeCountsByTenant` after EXECUTION_LEASE.
  await stores.childQueue.markWaitingForChildren?.("t1", "c1", false, 2);
  await childLeases.acquire("default", "c1", seconds(5));
  await clock.advance(EXECUTION_LEASE);
  await clock.advance(seconds(5));
  expect(await stores.childQueue.activeCountsByTenant?.()).toEqual(new Map());
};

const assertChildLeastInFlight = async (
  env: SplitQueueEnv,
  capped: ReturnType<SplitQueueEnv["makeFairness"]>,
): Promise<void> => {
  const { stores, clock } = env;
  // t1 has 1 local + 2 ext = 3; t2 has 2 local + 0 ext = 2 -> picks t2.
  for (const [id, t] of [
    ["c-t2-1", "t2"],
    ["c-t2-2", "t2"],
    ["q-t1", "t1"],
    ["q-t2", "t2"],
  ] as const) {
    await stores.childQueue.saveIfAbsent(
      queuedChild(id, { tenantId: t, rootExecutionId: id, queuedAt: clock.now() }),
    );
    if (id.startsWith("c-")) await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
  }
  const childPicked = await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc(undefined, {
    strategy: QueueBalancingStrategy.TenantLeastInFlight,
    externalActiveByTenant: new Map([["t1", 2]]),
  });
  expect(childPicked?.tenantId).toBe("t2");
  const askChild = await capped.claimFor("child");
  expect(askChild?.externalActiveByTenant?.get("t2")).toBe(1);
  if (askChild !== undefined)
    expect(await stores.childQueue.hasQueuedUnderCap?.(askChild)).toBe(false);
};

const CASE_9 = async (env: SplitQueueEnv): Promise<void> => {
  const { stores, clock, makeFairness } = env;
  await stores.rootQueue.enqueue(queuedRoot("r1", { tenantId: "t1", queuedAt: clock.now() }));
  await stores.rootQueue.enqueue(queuedRoot("r2", { tenantId: "t2", queuedAt: clock.now() }));
  await stores.childQueue.saveIfAbsent(
    queuedChild("c1", { tenantId: "t1", rootExecutionId: "r1", queuedAt: clock.now() }),
  );
  await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
  const lif = makeFairness({ balancing: QueueBalancingStrategy.TenantLeastInFlight });
  expect((await claimRoot(env, lif))?.tenantId).toBe("t2");
  const capped = makeFairness({
    balancing: QueueBalancingStrategy.TenantRoundRobin,
    maxConcurrentPerTenant: 1,
  });
  const askRoot = await capped.claimFor("root");
  expect(askRoot?.externalActiveByTenant?.get("t1")).toBe(1);
  if (askRoot !== undefined)
    expect(await stores.rootQueue.hasQueuedUnderCap?.(askRoot)).toBe(false);
  await assertChildLeastInFlight(env, capped);
};

const expectUnsupported = (fn: () => unknown): void => {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ kind: StoreErrorKind.DeploymentUnsupported });
};

const CASE_10 = ({ stores, makeFairness }: SplitQueueEnv): void => {
  const noRoot = withoutMethod(stores.rootQueue, "activeCountsByTenant");
  const noChild = withoutMethod(stores.childQueue, "activeCountsByTenant");
  expectUnsupported(() =>
    makeFairness(
      { balancing: QueueBalancingStrategy.TenantRoundRobin, maxConcurrentPerTenant: 2 },
      { rootQueue: noRoot },
    ),
  );
  expectUnsupported(() =>
    makeFairness(
      { balancing: QueueBalancingStrategy.TenantLeastInFlight },
      { childQueue: noChild },
    ),
  );
};

const CASE_11 = async (env: SplitQueueEnv): Promise<void> => {
  const { stores, clock, makeFairness } = env;
  for (const id of ["r1", "r2"])
    await stores.rootQueue.enqueue(queuedRoot(id, { tenantId: "t1", queuedAt: clock.now() }));
  for (const id of ["c1", "c2"])
    await stores.childQueue.saveIfAbsent(
      queuedChild(id, { tenantId: "t1", rootExecutionId: "r1", queuedAt: clock.now() }),
    );
  const f = makeFairness({
    balancing: QueueBalancingStrategy.TenantRoundRobin,
    maxConcurrentPerTenant: 1,
  });
  const [rClaim, cClaim] = await Promise.all([claimRoot(env, f), claimChild(env, f)]);
  expect(await claimRoot(env, f)).toBeUndefined();
  expect(await claimChild(env, f)).toBeUndefined();
  if (cClaim !== undefined)
    await stores.childQueue.completeByTenantIdAndExecutionId("t1", cClaim.executionId, {
      status: ExecutionRecordStatus.Answered,
    });
  if (rClaim === undefined) return;
  expect(await claimChild(env, f)).toBeUndefined();
  await stores.rootQueue.completeByTenantIdAndExecutionId(
    "t1",
    rClaim.executionId,
    ExecutionRecordStatus.Answered,
  );
  expect(await claimChild(env, f)).toBeDefined();
  expect(await claimRoot(env, f)).toBeUndefined();
};

const CASES: readonly (readonly [string, (env: SplitQueueEnv) => void | Promise<void>])[] = [
  ["case 7: combined cap — root, child, and isolated-worker claims block at cap 2", CASE_7],
  [
    "case 8: no deadlock on waiting parent — waiting rows and expired leases drop out of activeCountsByTenant",
    CASE_8,
  ],
  [
    "case 9: hasQueuedUnderCap & TenantLeastInFlight incorporate local + externalActiveByTenant on both queues",
    CASE_9,
  ],
  ["case 10: startup fail-closed when either split store lacks activeCountsByTenant", CASE_10],
  [
    "case 11: bounded overshoot — concurrent cross-backend claims over cap 1 self-correct on subsequent claim",
    CASE_11,
  ],
];

/** Registers cases 7–11: cross-backend `maxConcurrentPerTenant` and `TenantLeastInFlight`. */
export function registerSplitCapCases(getEnv: () => SplitQueueEnv): void {
  for (const [name, run] of CASES) it(name, () => run(getEnv()));
}
