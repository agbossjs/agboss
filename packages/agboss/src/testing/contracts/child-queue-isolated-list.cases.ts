import { expect } from "vitest";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import {
  AnyWorker,
  claimGeneral,
  claimIsolated,
  listed,
  save,
  type Store,
} from "./child-queue-isolated-subject.js";
import type { ContractCase } from "./define.js";
import { ROUND_ROBIN, cappedAt, neededOf } from "./queue-fairness-subject.js";

const LIST_CASES: readonly ContractCase<Store>[] = [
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
    name: "fair claim (#1616): the turns are made of every queued isolated child, and the list cut after them: a long backlog hides no tenant",
    run: async ({ first }) => {
      for (let number = 1; number <= 70; number += 1)
        await save(first, `A-${String(number)}`, number);
      await save(first, "B-1", 100);

      expect(await listed(first, ROUND_ROBIN, 2)).toBe("A-1 B-1");
      expect(await listed(first, cappedAt(1), 2)).toBe("A-1 B-1");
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

/** #1616: what a supervisor starts processes by — the queued `IsolatedWorker` children that may run now, in their tenants' turns. A read. */
export const ISOLATED_LIST_CASES: readonly ContractCase<Store>[] = [...LIST_CASES];
