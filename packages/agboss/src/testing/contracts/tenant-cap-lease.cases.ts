import { expect } from "vitest";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../infrastructure/execution-lease-contract.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { minutes, seconds } from "../../units/index.js";
import type { ContractCase, ProbeCheck } from "./define.js";
import { cappedAt } from "./queue-fairness-subject.js";
import {
  claimChild,
  claimRoot,
  endRoot,
  saveChild,
  saveRoot,
  type TenantCapStores,
} from "./tenant-cap-subject.js";

/** #1616: what the leases and the framework's hold say of a claimed row under `maxConcurrentPerTenant`. */

const LEASE = seconds(30);

const LEASES: ProbeCheck<TenantCapStores> = {
  name: "TenantCapStores.leases",
  isPresent: ({ leases }) => leases !== undefined,
  without:
    "a claimed row whose lease ran out or whose tree is held takes no place, a resumed root takes one",
};

const leasesOf = ({ leases }: TenantCapStores): ExecutionLeaseRepository => {
  if (leases === undefined) throw new Error("the target has no leases");
  return leases;
};

async function acquired(stores: TenantCapStores, executionId: string): Promise<ExecutionLease> {
  const lease = await leasesOf(stores).acquire("A", executionId, LEASE);
  if (lease === undefined) throw new Error(`the lease of ${executionId} was refused`);
  return lease;
}

/** What the leases and the hold say of a row. */
const CASES: readonly ContractCase<TenantCapStores>[] = [
  {
    name: "tenant cap (#1616): a row whose worker died frees its place when its lease runs out, not before; a renewed one keeps it",
    probe: LEASES,
    run: async ({ clock, first, second }) => {
      for (const [id, at] of [
        ["A-1", 0],
        ["A-2", 1],
      ] as const)
        await saveRoot(first, id, at);
      expect(await claimRoot(first)).toBe("A-1");
      const lease = await acquired(first, "A-1");
      await clock.advance(seconds(20));
      expect(await leasesOf(first).renew(lease, LEASE)).toBeDefined();

      // past a lease's length after the claim, the renewed lease lives
      await clock.advance(seconds(20));
      expect(await claimRoot(second)).toBeUndefined();

      // no renewal any more: the worker is dead
      await clock.advance(seconds(11));
      expect(await claimRoot(second)).toBe("A-2");
    },
  },
  {
    name: "tenant cap (#1616): a claimed row counts before its worker took the lease",
    probe: LEASES,
    run: async ({ first, second }) => {
      await saveChild(first, "A-1", 0, { root: "gone" });
      await saveRoot(first, "A-2", 1);
      expect(await claimChild(first)).toBe("A-1");
      expect(await claimRoot(second)).toBeUndefined();
      await acquired(first, "A-1");
      expect(await claimRoot(second)).toBeUndefined();
    },
  },
  {
    name: "tenant cap (#1616): a tree the framework holds takes no place, its children neither, and takes it again once the hold is cleared",
    probe: LEASES,
    run: async ({ first, second }) => {
      await saveRoot(first, "A-root", 0);
      await saveRoot(first, "A-next", 1);
      await saveChild(first, "A-child", 2, { root: "A-root" });
      expect(await claimRoot(first, cappedAt(2))).toBe("A-root");
      expect(await claimChild(first, cappedAt(2))).toBe("A-child");
      await acquired(first, "A-root");
      await acquired(first, "A-child");
      expect(await claimRoot(second)).toBeUndefined();
      const tree = { tenantId: "A", rootExecutionId: "A-root" };

      await leasesOf(first).raiseFrameworkHold(tree, { reason: HoldReason.NoCompatibleBuild });
      expect(await claimRoot(second)).toBe("A-next");
      expect(await endRoot(second, "A-next")).toBe(true);
      await leasesOf(first).clearFrameworkHold(tree);
      await saveRoot(first, "A-last", 3);

      expect(await claimRoot(second, cappedAt(2))).toBeUndefined();
      expect(await claimRoot(second, cappedAt(3))).toBe("A-last");
    },
  },
  {
    name: "tenant cap (#1616): a paused root an answer resumed counts while its lease lives: it goes on at the cap, and no queued root starts",
    probe: LEASES,
    run: async ({ clock, first, second }) => {
      for (const [id, at] of [
        ["A-1", 0],
        ["A-2", 1],
        ["A-3", 2],
      ] as const)
        await saveRoot(first, id, at);
      expect(await claimRoot(first)).toBe("A-1");
      const run = await acquired(first, "A-1");
      expect(await endRoot(first, "A-1", ExecutionRecordStatus.Paused)).toBe(true);
      await leasesOf(first).release(run);
      expect(await claimRoot(second)).toBe("A-2");

      // the answer resumes A-1 under a lease of its own while A-2 fills the cap: never refused
      const resumed = await acquired(first, "A-1");
      expect(await endRoot(second, "A-2")).toBe(true);
      expect(await claimRoot(second)).toBeUndefined();
      await clock.advance(minutes(1));
      // that worker died: its lease ran out
      expect(await claimRoot(second)).toBe("A-3");
      expect(resumed.token).toBeGreaterThan(run.token);
    },
  },
];

/** Every case of the leases and the hold. */
export const tenantCapLeaseCases = (): readonly ContractCase<TenantCapStores>[] => CASES;
