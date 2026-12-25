import { expect } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import { queuedRoot as root } from "./queued-root.js";

const at = (second: number): Date => new Date(`2026-01-05T09:00:0${String(second)}Z`);
const asBuild = (selfBuildId: string, pinnedOnly = false) => ({
  selfBuildId,
  buildSequence: 1,
  entries: [],
  ...(pinnedOnly ? { pinnedOnly } : {}),
});

/** What a worker leaves in the queue, and that nothing waits unseen behind it (#1665). */
const ROOT_QUEUE_LEFT_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "a claimer that cannot build a profile leaves its roots and shadows, takes what is behind them, and another claims them (#1665)",
    run: async ({ first, second }) => {
      await first.enqueue(root("r-haiku", { targetProfile: "haiku", queuedAt: at(1) }));
      await first.enqueue(
        root("r-shadow", { targetProfile: "haiku", isShadowDryRun: true, queuedAt: at(2) }),
      );
      await first.enqueue(root("r-opus", { targetProfile: "opus", queuedAt: at(3) }));
      await first.enqueue(root("r-plain", { queuedAt: at(4) }));
      const without = { ...asBuild("v1"), withoutProfiles: ["haiku", "gone"] };

      expect(await first.claimNextQueued(without)).toMatchObject({ executionId: "r-opus" });
      expect(await first.claimNextQueued(without)).toMatchObject({ executionId: "r-plain" });
      expect(await first.claimNextQueued(without)).toBeUndefined();

      expect(await second.claimNextQueued(asBuild("v1"))).toMatchObject({ executionId: "r-haiku" });
    },
  },
  {
    name: "a root pinned to a build is claimed by it whatever build queued it: the pin goes before the rank, never before the entries (#1665)",
    run: async ({ first }) => {
      const newer = { targetBuildId: "v2", snapshotHash: "h9", buildSequence: 9 };
      await first.enqueue(root("r-pinned", newer));
      await first.enqueue(root("r-unpinned", { ...newer, targetBuildId: undefined }));
      const v2 = { selfBuildId: "v2", buildSequence: 2 };

      expect(await first.claimNextQueued({ ...v2, entries: [] })).toBeUndefined();
      const entries = [{ snapshotHash: "h9", entryKey: "items-workflow:items-start" }];
      expect(await first.claimNextQueued({ ...v2, entries })).toMatchObject({
        executionId: "r-pinned",
      });
      expect(await first.claimNextQueued({ ...v2, entries })).toBeUndefined();
    },
  },
  {
    name: "a build releases the roots pinned to it that it cannot start, once they waited long enough: to control, a shadow dropped, no other's (#1665)",
    run: async ({ first }) => {
      const mine = { experimentId: "exp-1", variantId: "v2", targetBuildId: "v2" };
      const stamped = { snapshotHash: "h9", buildSequence: 9 };
      await first.enqueue(root("r-stuck", { ...mine, ...stamped, queuedAt: at(1) }));
      await first.enqueue(
        root("r-shadow", { ...mine, ...stamped, isShadowDryRun: true, queuedAt: at(1) }),
      );
      await first.enqueue(root("r-startable", { ...mine, snapshotHash: "h1", queuedAt: at(1) }));
      await first.enqueue(root("r-unstamped", { ...mine, queuedAt: at(1) }));
      await first.enqueue(root("r-young", { ...mine, ...stamped, queuedAt: at(5) }));
      await first.enqueue(
        root("r-other", { ...mine, ...stamped, targetBuildId: "v3", queuedAt: at(1) }),
      );
      const v2 = {
        ...asBuild("v2", true),
        entries: [{ snapshotHash: "h1", entryKey: "items-workflow:items-start" }],
      };

      expect(await first.releaseUnstartablePins(v2, at(5))).toBe(2);

      const read = (id: string) => first.findByTenantIdAndExecutionId("default", id);
      expect(await read("r-stuck")).toEqual(root("r-stuck", { ...stamped, queuedAt: at(1) }));
      expect(await read("r-shadow")).toBeUndefined();
      for (const id of ["r-startable", "r-unstamped", "r-young"])
        expect((await read(id))?.targetBuildId, id).toBe("v2");
      expect((await read("r-other"))?.targetBuildId).toBe("v3");
      expect(await first.releaseUnstartablePins({ ...v2, selfBuildId: undefined }, at(9))).toBe(0);
    },
  },
  {
    name: "the queued roots of every variant are counted, with the first one's time: nothing waits unseen (#1665)",
    run: async ({ first, second }) => {
      const v2 = { experimentId: "exp-1", variantId: "v2", targetProfile: "haiku" };
      await first.enqueue(root("r-1", { ...v2, queuedAt: at(3) }));
      await first.enqueue(root("r-2", { ...v2, queuedAt: at(2) }));
      await first.enqueue(root("r-3", { ...v2, isShadowDryRun: true, queuedAt: at(1) }));
      await first.enqueue(
        root("r-4", { experimentId: "exp-0", variantId: "v9", targetBuildId: "b9" }),
      );
      await first.enqueue(root("r-plain", { queuedAt: at(4) }));

      expect(await second.queuedOfVariants()).toEqual([
        {
          experimentId: "exp-0",
          variantId: "v9",
          targetBuildId: "b9",
          targetProfile: undefined,
          isShadowDryRun: false,
          queued: 1,
          oldestQueuedAt: at(0),
        },
        {
          experimentId: "exp-1",
          variantId: "v2",
          targetBuildId: undefined,
          targetProfile: "haiku",
          isShadowDryRun: false,
          queued: 2,
          oldestQueuedAt: at(2),
        },
        {
          experimentId: "exp-1",
          variantId: "v2",
          targetBuildId: undefined,
          targetProfile: "haiku",
          isShadowDryRun: true,
          queued: 1,
          oldestQueuedAt: at(1),
        },
      ]);
    },
  },
  {
    name: "the ended roots of an experiment are counted by variant and hour: control's too, and none that did not run, rests, is a shadow or another's (#1665)",
    run: async ({ first, second }) => {
      const of = (variantId: string, more = {}) => ({ experimentId: "exp-1", variantId, ...more });
      const ending = {
        "r-control": [of("control"), ExecutionRecordStatus.Answered],
        "r-failed": [of("v2"), ExecutionRecordStatus.Failed],
        "r-cancelled": [of("v2"), ExecutionRecordStatus.Cancelled],
        "r-paused": [of("v2"), ExecutionRecordStatus.Paused],
        "r-shadow": [of("v2", { isShadowDryRun: true }), ExecutionRecordStatus.Answered],
        "r-other": [{ experimentId: "exp-2", variantId: "v2" }, ExecutionRecordStatus.Answered],
        "r-plain": [{}, ExecutionRecordStatus.Answered],
      } as const;
      for (const [id, [target]] of Object.entries(ending)) await first.enqueue(root(id, target));
      const claimed = new Map<string, Date>();
      for (let row = await first.claimNextQueued(); row; row = await first.claimNextQueued())
        claimed.set(row.executionId, row.claimedAt ?? at(0));
      // queued after the claims: withdrawn before any worker took it, and one that still waits
      await first.enqueue(root("r-withdrawn", { ...of("v2"), idempotencyKeyDigest: "key" }));
      await first.enqueue(root("r-waits", of("v2")));
      for (const [id, [, status]] of Object.entries(ending))
        expect(
          await first.completeIfClaimed("default", id, claimed.get(id) ?? at(0), status),
          id,
        ).toBe(true);
      expect(await first.withdrawQueuedByExecutionId("default", "r-withdrawn")).toBe(true);

      const counted = await second.endedOfExperiment("exp-1");

      const ended = (await first.findByTenantIdAndExecutionId("default", "r-failed"))?.endedAt;
      const hourStartMs = Math.floor(Number(ended) / 3_600_000) * 3_600_000;
      expect(counted.map((one) => [one.variantId, one.ended])).toEqual([
        ["control", 1],
        ["v2", 2],
      ]);
      expect(counted.at(-1)?.hourStartMs).toBe(hourStartMs);
    },
  },
];

/** The cases of what a worker leaves in the queue, for the root queue's contract. */
export const rootQueueLeftCases = (): readonly ContractCase<RootExecutionQueueRepository>[] =>
  ROOT_QUEUE_LEFT_CASES;
