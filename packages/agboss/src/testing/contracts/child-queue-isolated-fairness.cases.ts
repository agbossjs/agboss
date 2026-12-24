import { expect } from "vitest";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import { ChildPlacement } from "../../flow/child-placement.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import type { ContractCase } from "./define.js";
import { ROUND_ROBIN, cappedAt, neededOf } from "./queue-fairness-subject.js";
import { queuedChild } from "./queued-child.js";

/**
 * #1616 on the `IsolatedWorker` children: their process is started first and claims its one child by id, so the cap and the charge are
 * of that claim, and the read a supervisor starts processes by names only the children that may run now, in the order of their turns.
 */

type Store = ChildExecutionQueueRepository;

const START = Date.parse("2026-01-05T09:00:00Z");

/** Queues `A-1` as a child of tenant `A`, `at` seconds after the suite's start; isolated unless `placement` says otherwise. */
async function save(
  store: Store,
  id: string,
  at: number,
  fields: Parameters<typeof queuedChild>[1] = {},
): Promise<void> {
  await store.saveIfAbsent(
    queuedChild(id, {
      tenantId: tenantOf(id),
      queuedAt: new Date(START + at * 1000),
      placement: ChildPlacement.IsolatedWorker,
      ...fields,
    }),
  );
}

const tenantOf = (id: string): string => id.slice(0, 1);

/** The targeted claim of a fork; the id of the row it got. */
const claimIsolated = async (store: Store, id: string, fairness: QueueClaimFairness) =>
  (await store.claimIsolatedWorkerByTenantIdAndExecutionId(tenantOf(id), id, undefined, fairness))
    ?.executionId;

const claimGeneral = async (store: Store, fairness: QueueClaimFairness) =>
  (await store.claimFirstByStatusQueuedOrderByDepthDesc(undefined, fairness))?.executionId;

const end = (store: Store, id: string): Promise<boolean> =>
  store.completeByTenantIdAndExecutionId(tenantOf(id), id, {
    status: ExecutionRecordStatus.Answered,
  });

/** The ids a supervisor may start a process for, in order. */
const listed = async (store: Store, fairness?: QueueClaimFairness, limit = 10): Promise<string> =>
  (await store.findQueuedIsolatedWorkerChildren(limit, undefined, fairness))
    .map((row) => row.executionId)
    .join(" ");

const AnyWorker = { placement: ChildPlacement.AnyWorker } as const;

const CLAIM_CASES: readonly ContractCase<Store>[] = [
  {
    name: "fair claim (#1616): an isolated child of a tenant at its cap is not claimed by its id, stays queued, and is once a place is free",
    run: async ({ first, second }) => {
      await save(first, "A-1", 0, AnyWorker);
      await save(first, "A-2", 1);
      await save(first, "B-1", 2);
      expect(await claimGeneral(first, cappedAt(1))).toBe("A-1");

      expect(await claimIsolated(second, "A-2", cappedAt(1))).toBeUndefined();
      expect(await second.findByTenantIdAndExecutionId("A", "A-2")).toMatchObject({
        status: ExecutionRecordStatus.Queued,
      });
      expect(await claimIsolated(second, "B-1", cappedAt(1))).toBe("B-1");
      expect(await end(first, "A-1")).toBe(true);
      expect(await claimIsolated(second, "A-2", cappedAt(1))).toBe("A-2");
    },
  },
  {
    name: "fair claim (#1616): isolated children claimed by id at once never take a tenant over its cap",
    run: async ({ first, second }) => {
      const ids = ["A-1", "A-2", "A-3", "A-4"];
      for (const [at, id] of ids.entries()) await save(first, id, at);

      const claimed = await Promise.all(
        ids.map((id, index) => claimIsolated(index % 2 === 0 ? first : second, id, cappedAt(2))),
      );

      expect(claimed.filter((id) => id !== undefined)).toHaveLength(2);
    },
  },
  {
    name: "fair claim (#1616): an excluded tenant's isolated child is not claimed by its id",
    run: async ({ first }) => {
      await save(first, "A-1", 0);
      const fairness = { ...ROUND_ROBIN, excludeTenantIds: ["A"] };

      expect(await claimIsolated(first, "A-1", fairness)).toBeUndefined();
      expect(await claimIsolated(first, "A-1", ROUND_ROBIN)).toBe("A-1");
    },
  },
  {
    name: "fair claim (#1616): an isolated child that waits for its own children leaves its place",
    run: async ({ first, second }) => {
      await save(first, "A-1", 0);
      await save(first, "A-2", 1);
      expect(await claimIsolated(first, "A-1", cappedAt(1))).toBe("A-1");
      expect(await claimIsolated(second, "A-2", cappedAt(1))).toBeUndefined();

      await neededOf("markWaitingForChildren", first.markWaitingForChildren?.("A", "A-1", true, 1));

      expect(await claimIsolated(second, "A-2", cappedAt(1))).toBe("A-2");
    },
  },
];

const CHARGE_CASES: readonly ContractCase<Store>[] = [
  {
    name: "fair claim (#1616): the claim of an isolated child charges its tenant: the other tenant is served next",
    run: async ({ first }) => {
      await save(first, "A-1", 0);
      await save(first, "A-2", 1, AnyWorker);
      await save(first, "B-1", 2, AnyWorker);
      expect(await claimIsolated(first, "A-1", ROUND_ROBIN)).toBe("A-1");

      expect(await claimGeneral(first, ROUND_ROBIN)).toBe("B-1");
      expect(await claimGeneral(first, ROUND_ROBIN)).toBe("A-2");
    },
  },
  {
    name: "fair claim (#1616): an isolated child's claim is charged by the tenant's weight",
    run: async ({ first }) => {
      const weighted = { strategy: QueueBalancingStrategy.TenantWeighted };
      await save(first, "A-1", 9, { tenantWeight: 2 });
      await save(first, "A-2", 9, { ...AnyWorker, tenantWeight: 2 });
      await save(first, "B-1", 0, AnyWorker);
      await save(first, "B-2", 1, AnyWorker);
      expect(await claimIsolated(first, "A-1", weighted)).toBe("A-1");
      expect(await claimGeneral(first, weighted)).toBe("B-1");

      // A starts at half a charge, B at a whole one
      expect(await claimGeneral(first, weighted)).toBe("A-2");
    },
  },
  {
    name: "fair claim (#1616): an isolated child put back, or refused at the cap, costs its tenant no turn",
    run: async ({ first }) => {
      await save(first, "A-1", 0);
      await save(first, "A-2", 1, AnyWorker);
      await save(first, "B-1", 2, AnyWorker);
      const claimed = await first.claimIsolatedWorkerByTenantIdAndExecutionId(
        "A",
        "A-1",
        undefined,
        ROUND_ROBIN,
      );
      expect(claimed !== undefined && (await first.saveIfAbsent(claimed))).toBe(true);
      const excluded = { ...ROUND_ROBIN, excludeTenantIds: ["A"] };
      expect(await claimIsolated(first, "A-1", excluded)).toBeUndefined();

      expect(await claimGeneral(first, ROUND_ROBIN)).toBe("A-2");
    },
  },
];

const READ_CASES: readonly ContractCase<Store>[] = [
  {
    name: "fair claim (#1616): the isolated children listed are those with a place under the cap, as many as there are places",
    run: async ({ first }) => {
      await save(first, "A-0", 0, AnyWorker);
      for (const number of [1, 2, 3]) await save(first, `A-${String(number)}`, number);
      await save(first, "B-1", 9);
      expect(await claimGeneral(first, cappedAt(1))).toBe("A-0");

      expect(await listed(first, cappedAt(1))).toBe("B-1");
      expect(await listed(first, cappedAt(3))).toBe("B-1 A-1 A-2");
      expect(await listed(first, { ...cappedAt(3), excludeTenantIds: ["A"] })).toBe("B-1");
      expect(await listed(first)).toBe("A-1 A-2 A-3 B-1");
      // a read charges no one
      expect(await claimIsolated(first, "B-1", ROUND_ROBIN)).toBe("B-1");
      expect(await listed(first, ROUND_ROBIN)).toBe("A-1 A-2 A-3");
    },
  },
  {
    name: "fair claim (#1616): the isolated children are listed in their tenants' turns at their depth, the deepest first",
    run: async ({ first }) => {
      for (const number of [1, 2, 3])
        await save(first, `A-${String(number)}`, number, { tenantWeight: 2 });
      await save(first, "B-1", 8);
      await save(first, "B-2", 9);
      await save(first, "B-deep", 10, { depth: 5 });

      expect(await listed(first, ROUND_ROBIN)).toBe("B-deep A-1 B-1 A-2 B-2 A-3");
      expect(await listed(first, ROUND_ROBIN, 2)).toBe("B-deep A-1");
      expect(await listed(first, { strategy: QueueBalancingStrategy.TenantWeighted })).toBe(
        "B-deep A-1 B-1 A-2 A-3 B-2",
      );
      expect(await listed(first, { strategy: QueueBalancingStrategy.TenantLeastInFlight })).toBe(
        "B-deep A-1 B-1 A-2 B-2 A-3",
      );
      expect(await listed(first, { strategy: QueueBalancingStrategy.Fifo })).toBe(
        "B-deep A-1 A-2 A-3 B-1 B-2",
      );
    },
  },
  {
    name: "fair claim (#1616): hasQueuedUnderCap counts an isolated child like the rest: not while its tenant is at the cap",
    run: async ({ first }) => {
      await save(first, "A-1", 0, AnyWorker);
      expect(await claimGeneral(first, cappedAt(1))).toBe("A-1");
      await save(first, "A-2", 1);
      const hasRoom = () => neededOf("hasQueuedUnderCap", first.hasQueuedUnderCap?.(cappedAt(1)));

      expect(await hasRoom()).toBe(false);
      await save(first, "B-1", 2);
      expect(await hasRoom()).toBe(true);
    },
  },
];

/** Every case of the isolated children, part of `childQueueFairnessContract`. */
export const ISOLATED_FAIRNESS_CASES: readonly ContractCase<Store>[] = [
  ...CLAIM_CASES,
  ...CHARGE_CASES,
  ...READ_CASES,
];
