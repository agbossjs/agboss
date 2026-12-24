import { expect } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { ISOLATED_LIST_CASES } from "./child-queue-isolated-list.cases.js";
import {
  AnyWorker,
  claimGeneral,
  claimIsolated,
  end,
  save,
  type Store,
} from "./child-queue-isolated-subject.js";
import type { ContractCase } from "./define.js";
import { ROUND_ROBIN, cappedAt, neededOf } from "./queue-fairness-subject.js";

/**
 * #1616 on the `IsolatedWorker` children: their process is started first and claims its one child by id, so the cap and the charge are
 * of that claim, and the read a supervisor starts processes by names only the children that may run now, in the order of their turns.
 */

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

/** The two ways a queue takes a claim back: the worker's own, and the claimed row saved again. */
const PUT_BACK: readonly {
  readonly how: string;
  readonly putBack: (store: Store, claimed: QueuedChildExecution) => Promise<boolean>;
}[] = [
  {
    how: "requeueIfClaimed",
    putBack: async (store, { tenantId, executionId, claimedAt, queuedAt }) =>
      claimedAt !== undefined &&
      (await store.requeueIfClaimed(tenantId, executionId, claimedAt, queuedAt)),
  },
  { how: "saveIfAbsent", putBack: (store, claimed) => store.saveIfAbsent(claimed) },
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
    name: "fair claim (#1616): the claim of an isolated child moves its depth's virtual time: a tenant that comes after it has no credit",
    run: async ({ first }) => {
      for (const number of [1, 2, 3]) {
        await save(first, `A-${String(number)}`, number);
        expect(await claimIsolated(first, `A-${String(number)}`, ROUND_ROBIN)).toBe(
          `A-${String(number)}`,
        );
      }
      for (const [at, id] of ["A-4", "A-5", "A-6", "B-1", "B-2", "B-3"].entries())
        await save(first, id, 10 + at, AnyWorker);

      const claimed: (string | undefined)[] = [];
      for (let claim = 1; claim <= 6; claim += 1)
        claimed.push(await claimGeneral(first, ROUND_ROBIN));

      // had the depth's time stayed, B's three would all go before A-4
      expect(claimed.join(" ")).toBe("A-4 B-1 A-5 B-2 A-6 B-3");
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
  ...PUT_BACK.map(({ how, putBack }): ContractCase<Store> => ({
    name: `fair claim (#1616): an isolated child put back by ${how}, or refused at the cap, costs its tenant no turn`,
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
      expect(claimed !== undefined && (await putBack(first, claimed))).toBe(true);
      const excluded = { ...ROUND_ROBIN, excludeTenantIds: ["A"] };
      expect(await claimIsolated(first, "A-1", excluded)).toBeUndefined();

      expect(await claimGeneral(first, ROUND_ROBIN)).toBe("A-2");
    },
  })),
];

/** Every case of the isolated children, part of `childQueueFairnessContract`. */
export const ISOLATED_FAIRNESS_CASES: readonly ContractCase<Store>[] = [
  ...CLAIM_CASES,
  ...CHARGE_CASES,
  ...ISOLATED_LIST_CASES,
];
