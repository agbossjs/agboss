import { expect } from "vitest";
import type {
  RootClaimEligibility,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import { queuedRoot as root } from "./queued-root.js";
import { rootQueueVariantCases } from "./root-execution-queue-variant.cases.js";

/**
 * #1465 R11 (ADR-0043) and #1614: a queued root names the build that queued it — `buildId`, `snapshotHash`, `buildSequence` —
 * and a claim passes the `(snapshotHash, "workflow:start")` pairs its build proved compatible and its own rank; the store's
 * one atomic claim takes only a root whose pair is allowed and whose rank is not above the claimer's. A row with no snapshot
 * is claimed as before, and one pinned to a build (`targetBuildId`, #1665) only by that build.
 */

const ENTRY = "items-workflow:items-start";

/** A root queued by build `v1` (rank 1). */
const built = (id: string, over: Record<string, unknown> = {}) =>
  root(id, { buildId: "v1", snapshotHash: "h1", buildSequence: 1, ...over });

const allow = (
  buildSequence: number,
  ...entries: readonly (readonly [string, string])[]
): RootClaimEligibility => ({
  buildSequence,
  entries: entries.map(([snapshotHash, entryKey]) => ({ snapshotHash, entryKey })),
});

const ROOT_QUEUE_BUILD_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "the build is kept as queued, and survives the claim (#1465)",
    run: async ({ first, second }) => {
      await first.enqueue(built("r-1"));
      expect(await second.findByTenantIdAndExecutionId("default", "r-1")).toMatchObject({
        buildId: "v1",
        snapshotHash: "h1",
        buildSequence: 1,
      });

      expect(await second.claimNextQueued(allow(1, ["h1", ENTRY]))).toMatchObject({
        executionId: "r-1",
        buildId: "v1",
        snapshotHash: "h1",
        buildSequence: 1,
      });
    },
  },
  {
    name: "a claim with no eligibility takes any root, and one with an unstamped root takes it whatever the eligibility says",
    run: async ({ first }) => {
      await first.enqueue(built("r-1", { snapshotHash: "unknown", buildSequence: 99 }));
      await first.enqueue(root("r-2"));

      expect((await first.claimNextQueued())?.executionId).toBe("r-1");
      expect((await first.claimNextQueued(allow(1)))?.executionId).toBe("r-2");
    },
  },
  {
    name: "a root whose pair is not allowed, or whose rank is above the claimer's, stays queued for a build that may",
    run: async ({ first, second }) => {
      await first.enqueue(built("r-1"));

      expect(await first.claimNextQueued(allow(1, ["h2", ENTRY]))).toBeUndefined();
      expect(
        await first.claimNextQueued(allow(1, ["h1", "items-workflow:other-start"])),
      ).toBeUndefined();
      expect(await first.claimNextQueued(allow(0, ["h1", ENTRY]))).toBeUndefined();
      expect(await first.claimNextQueued(allow(1))).toBeUndefined();

      expect(await second.claimNextQueued(allow(2, ["h1", ENTRY]))).toMatchObject({
        executionId: "r-1",
      });
    },
  },
  {
    name: "a refused root does not hide the one behind it: the claim goes on to the next that may be taken",
    run: async ({ first }) => {
      await first.enqueue(
        built("r-new", { buildSequence: 3, queuedAt: new Date("2026-01-05T09:00:01Z") }),
      );
      await first.enqueue(built("r-old", { queuedAt: new Date("2026-01-05T09:00:02Z") }));

      expect(await first.claimNextQueued(allow(1, ["h1", ENTRY]))).toMatchObject({
        executionId: "r-old",
      });
    },
  },
  {
    name: "a root pinned to a build is claimed by that build alone, and released to any build with its experiment (#1665)",
    run: async ({ first }) => {
      await first.enqueue(root("r-pinned", { targetBuildId: "v2", experimentId: "exp-1" }));
      await first.enqueue(
        root("r-shadow", {
          experimentId: "exp-1",
          isShadowDryRun: true,
          queuedAt: new Date("2026-01-05T09:00:05Z"),
        }),
      );

      expect(await first.claimNextQueued()).toMatchObject({ executionId: "r-shadow" });
      await first.enqueue(root("r-shadow-2", { experimentId: "exp-1", isShadowDryRun: true }));
      expect(await first.claimNextQueued({ ...allow(1), selfBuildId: "v1" })).toMatchObject({
        executionId: "r-shadow-2",
      });
      expect(await first.claimNextQueued({ ...allow(1), selfBuildId: "v1" })).toBeUndefined();

      expect(await first.releasePinnedBuildForExperiment("exp-1")).toBe(1);

      expect(await first.claimNextQueued({ ...allow(1), selfBuildId: "v1" })).toMatchObject({
        executionId: "r-pinned",
      });
    },
  },
  {
    name: "its depth leaves out the queued shadows of an experiment, and their age (#786, #1665)",
    run: async ({ first }) => {
      await first.enqueue(
        root("r-shadow", { isShadowDryRun: true, queuedAt: new Date("2026-01-05T09:00:01Z") }),
      );
      expect(await first.countByStatus()).toMatchObject({ queued: 0, oldestQueuedAt: undefined });

      const queuedAt = new Date("2026-01-05T09:00:07Z");
      await first.enqueue(root("r-live", { isShadowDryRun: false, queuedAt }));
      expect(await first.countByStatus()).toMatchObject({ queued: 1, oldestQueuedAt: queuedAt });
    },
  },
];

export const rootQueueBuildCases = (): readonly ContractCase<RootExecutionQueueRepository>[] => [
  ...ROOT_QUEUE_BUILD_CASES,
  ...rootQueueVariantCases(),
];
