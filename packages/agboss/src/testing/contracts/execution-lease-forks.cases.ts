import { expect } from "vitest";
import { ForkSourceGoneError, ErasureInProgressError } from "../../core/erasure-errors.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { ErasureKind, type ForkOrigin } from "../../infrastructure/execution-erasure.js";
import type { ContractCase } from "./define.js";
import {
  LEASE,
  TENANT,
  endedTree,
  ownersTrees,
  rootsOf,
  type Instances,
} from "./execution-lease-fence-gc.cases.js";

/**
 * A fork's link to its source (#1621), on the lease store: a live fork holds a copy of its source's data, so an erasure of the
 * source has to find it. The claim writes the source on the fork's fence row and refuses, in its one transaction, a source an
 * erasure blocks, one that is erased and one that is gone; `forksOf` reads the forks of a tree; and the GC of fence rows never
 * takes a row a living fork names — else the chain from an old source to a younger fork would be cut in the middle.
 */

/** A fork of `source` claimed with keys of its own, its lease taken and released. */
export async function endedFork(
  store: ExecutionLeaseRepository,
  root: string,
  source: string | ForkOrigin,
): Promise<void> {
  await claimedFork(store, root, source);
  const lease = await store.acquire(TENANT, root, LEASE);
  if (lease === undefined) throw new Error("a free tree's first acquire must take it");
  await store.release(lease);
}

export const claimedFork = (
  store: ExecutionLeaseRepository,
  root: string,
  source: string | ForkOrigin,
): Promise<boolean> =>
  store.claimExecutionId({
    tenantId: TENANT,
    executionId: root,
    ownerId: `owner-of-${root}`,
    threadId: `thread-of-${root}`,
    forkedFrom: typeof source === "string" ? { rootExecutionId: source } : source,
  });

export const forksOf = async (store: ExecutionLeaseRepository, root: string): Promise<string[]> =>
  rootsOf((await store.forksOf({ tenantId: TENANT, rootExecutionId: root }, { limit: 10 })).items);

/** What is left of a refused claim: the id is free, and the source has no fork. */
export async function expectNothingClaimed(
  store: ExecutionLeaseRepository,
  root: string,
): Promise<void> {
  expect(await ownersTrees(store, `owner-of-${root}`)).toEqual([]);
  expect(
    await store.claimExecutionId({ tenantId: TENANT, executionId: root, ownerId: "another" }),
  ).toBe(true);
}

/** The claim of a fork, and the read of a tree's forks. */
export const LEASE_FORK_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1621: a fork is read by its source, with its keys, by another instance; a page ends at its limit and goes on after the last",
    run: async ({ first, second }: Instances): Promise<void> => {
      await endedTree(first, "a");
      await endedTree(first, "other");
      for (const fork of ["f1", "f2", "f3"]) expect(await claimedFork(first, fork, "a")).toBe(true);
      await claimedFork(first, "of-other", "other");
      const source = { tenantId: TENANT, rootExecutionId: "a" };

      const page = await second.forksOf(source, { limit: 2 });

      expect(page.items).toMatchObject([
        { tenantId: TENANT, rootExecutionId: "f1", ownerId: "owner-of-f1", isErased: false },
        { tenantId: TENANT, rootExecutionId: "f2", threadId: "thread-of-f2", isErased: false },
      ]);
      const rest = await second.forksOf(source, { limit: 2, after: page.next });
      expect(rootsOf(rest.items)).toEqual(["f3"]);
      expect(rest.next).toBeUndefined();
      expect(await second.forksOf({ ...source, tenantId: "elsewhere" }, { limit: 2 })).toEqual({
        items: [],
      });
    },
  },
  {
    name: "#1621: a fork claimed with neither owner nor thread is read by its source all the same",
    run: async ({ first, second }: Instances): Promise<void> => {
      await endedTree(first, "a");
      await first.claimExecutionId({
        tenantId: TENANT,
        executionId: "keyless",
        forkedFrom: { rootExecutionId: "a" },
      });

      expect(await forksOf(second, "a")).toEqual(["keyless"]);
    },
  },
  {
    name: "#1621: a fork whose id another execution has is no claim, and makes that execution no fork",
    run: async ({ first, second }: Instances): Promise<void> => {
      await endedTree(first, "a");
      await endedTree(first, "taken");

      expect(await claimedFork(second, "taken", "a")).toBe(false);

      expect(await forksOf(first, "a")).toEqual([]);
      expect(await ownersTrees(first, "owner-of-taken")).toEqual(["taken"]);
    },
  },
  {
    name: "#1621: a source started with no key gets the keys the fork's claim knows it by, so an erasure by them finds it; keys it has stay",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.claimExecutionId({ tenantId: TENANT, executionId: "a" });
      const known = { rootExecutionId: "a", ownerId: "ann", threadId: "t-a" };
      expect(await claimedFork(first, "f1", known)).toBe(true);
      expect(await claimedFork(first, "f2", { ...known, ownerId: "bob" })).toBe(true);

      expect(await ownersTrees(second, "ann")).toEqual(["a"]);
      expect(await ownersTrees(second, "bob")).toEqual([]);
      expect(await forksOf(second, "a")).toEqual(["f1", "f2"]);
    },
  },
  {
    name: "#1621: an unfinished erasure of the source's owner, thread or tenant refuses a fork of it, by the source's own keys, and leaves nothing",
    run: async ({ first, second }: Instances): Promise<void> => {
      await endedTree(first, "a");
      await first.claimExecutionId({ tenantId: TENANT, executionId: "unkeyed" });
      const known = { rootExecutionId: "unkeyed", ownerId: "owner-of-a", threadId: "thread-of-a" };
      for (const [job, selector] of [
        ["by-owner", { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "owner-of-a" }],
        ["by-thread", { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "thread-of-a" }],
        ["by-tenant", { kind: ErasureKind.Tenant, tenantId: TENANT }],
      ] as const) {
        await first.openErasure({ jobId: job, selector, options: "{}" });
        for (const source of ["a", known])
          await expect(claimedFork(second, `fork-${job}`, source)).rejects.toBeInstanceOf(
            ErasureInProgressError,
          );
        await first.cancelErasure(job);
        expect(await forksOf(second, "a")).toEqual([]);
        await expectNothingClaimed(second, `fork-${job}`);
      }
    },
  },
  {
    name: "#1621: a fork of an erased source is refused for good, and leaves nothing",
    run: async ({ first, second }: Instances): Promise<void> => {
      await endedTree(first, "a");
      await first.markErased({ tenantId: TENANT, rootExecutionId: "a" });

      await expect(claimedFork(second, "fork", "a")).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ExecutionError.Erased && error.details?.rootExecutionId === "a",
      );
      await expectNothingClaimed(second, "fork");
    },
  },
  {
    name: "#1621: a fork of an execution nobody claimed, of another tenant's, of a child and of itself is refused: no erasure would find it",
    run: async ({ first, second }: Instances): Promise<void> => {
      await endedTree(first, "a");
      await first.claimExecutionId({ tenantId: "elsewhere", executionId: "theirs" });

      for (const source of ["never", "theirs", "a/child", "fork"])
        await expect(claimedFork(second, "fork", source)).rejects.toBeInstanceOf(
          ForkSourceGoneError,
        );
      await expectNothingClaimed(second, "fork");
    },
  },
];
