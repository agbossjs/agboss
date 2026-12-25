import { expect } from "vitest";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import { queuedRoot as root } from "./queued-root.js";
import { ROOT_LIVE_FIRST_CASES } from "./root-execution-queue-fairness.cases.js";
import { rootQueueLeftCases } from "./root-execution-queue-left.cases.js";

/**
 * #1665 (ADR-0048): an experiment has `1..N` variants on `1..N` builds. Aborting one releases only its queued roots — the
 * healthy siblings stay pinned — and a canary worker (`pinnedOnly`) claims only the roots pinned to its own build.
 */

const at = (second: number): Date => new Date(`2026-01-05T09:00:0${String(second)}Z`);
const asBuild = (selfBuildId: string, pinnedOnly = false) => ({
  selfBuildId,
  buildSequence: 1,
  entries: [],
  ...(pinnedOnly ? { pinnedOnly } : {}),
});

const ROOT_QUEUE_VARIANT_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "releasing one variant of an experiment frees its queued roots and drops its queued shadows, and no sibling's (#1665)",
    run: async ({ first, second }) => {
      const pinned = { experimentId: "exp-1" };
      await first.enqueue(root("r-bad", { ...pinned, variantId: "v2", targetBuildId: "v2" }));
      await first.enqueue(root("r-good", { ...pinned, variantId: "v3", targetBuildId: "v3" }));
      await first.enqueue(
        root("r-shadow-bad", { ...pinned, variantId: "v2", isShadowDryRun: true }),
      );
      await first.enqueue(
        root("r-shadow-good", { ...pinned, variantId: "v3", isShadowDryRun: true }),
      );
      await first.enqueue(
        root("r-other", { experimentId: "exp-2", variantId: "v2", targetBuildId: "v2" }),
      );

      expect(await second.releasePinnedBuildForExperiment("exp-1", "v2")).toBe(2);

      const read = (id: string) => first.findByTenantIdAndExecutionId("default", id);
      expect((await read("r-bad"))?.targetBuildId).toBeUndefined();
      expect(await read("r-shadow-bad")).toBeUndefined();
      expect((await read("r-good"))?.targetBuildId).toBe("v3");
      expect(await read("r-shadow-good")).toBeDefined();
      expect((await read("r-other"))?.targetBuildId).toBe("v2");
    },
  },
  {
    name: "released without a variant still frees every variant of the experiment (#1665)",
    run: async ({ first }) => {
      await first.enqueue(
        root("r-1", { experimentId: "exp-1", variantId: "v2", targetBuildId: "v2" }),
      );
      await first.enqueue(
        root("r-2", { experimentId: "exp-1", variantId: "v3", targetBuildId: "v3" }),
      );

      expect(await first.releasePinnedBuildForExperiment("exp-1")).toBe(2);
    },
  },
  {
    name: "a released root is a plain root of control: no build, no profile, no experiment and no variant is left on it (#1665)",
    run: async ({ first }) => {
      await first.enqueue(
        root("r-1", { experimentId: "exp-1", variantId: "v2", targetProfile: "haiku" }),
      );
      await first.enqueue(
        root("r-2", { experimentId: "exp-1", variantId: "v2", targetBuildId: "v2" }),
      );

      expect(await first.releasePinnedBuildForExperiment("exp-1", "v2")).toBe(2);

      for (const id of ["r-1", "r-2"])
        expect(await first.findByTenantIdAndExecutionId("default", id)).toEqual(root(id));
    },
  },
  {
    name: "a running or ended root of the variant is not released (#1665)",
    run: async ({ first }) => {
      await first.enqueue(
        root("r-run", {
          experimentId: "exp-1",
          variantId: "v2",
          targetBuildId: "v2",
          queuedAt: at(1),
        }),
      );
      await first.claimNextQueued({ ...asBuild("v2") });

      expect(await first.releasePinnedBuildForExperiment("exp-1", "v2")).toBe(0);
      expect((await first.findByTenantIdAndExecutionId("default", "r-run"))?.targetBuildId).toBe(
        "v2",
      );
    },
  },
  {
    name: "a canary worker claims only the roots pinned to its own build; any other worker still takes the unpinned ones (#1665)",
    run: async ({ first }) => {
      await first.enqueue(root("r-unpinned", { queuedAt: at(1) }));
      await first.enqueue(root("r-v3", { targetBuildId: "v3", queuedAt: at(2) }));
      await first.enqueue(root("r-v2", { targetBuildId: "v2", queuedAt: at(3) }));

      expect(await first.claimNextQueued(asBuild("v2", true))).toMatchObject({
        executionId: "r-v2",
      });
      expect(await first.claimNextQueued(asBuild("v2", true))).toBeUndefined();
      expect(await first.claimNextQueued(asBuild("v1"))).toMatchObject({
        executionId: "r-unpinned",
      });
      expect(await first.claimNextQueued(asBuild("v3", true))).toMatchObject({
        executionId: "r-v3",
      });
    },
  },
  {
    name: "a canary claim with no build of its own takes nothing (#1665)",
    run: async ({ first }) => {
      await first.enqueue(root("r-unpinned"));

      expect(
        await first.claimNextQueued({ buildSequence: 1, entries: [], pinnedOnly: true }),
      ).toBeUndefined();
    },
  },
];

export const rootQueueVariantCases = (): readonly ContractCase<RootExecutionQueueRepository>[] => [
  ...ROOT_QUEUE_VARIANT_CASES,
  ...rootQueueLeftCases(),
  ...ROOT_LIVE_FIRST_CASES,
];
