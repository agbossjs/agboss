import { expect } from "vitest";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { seconds } from "../../units/index.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import { rootQueueBuildCases } from "./root-execution-queue-build.cases.js";
import { rootQueueCodecCases } from "./root-execution-queue-codec.cases.js";
import { rootQueueEdgeCases } from "./root-execution-queue-edge.cases.js";
import { rootQueuePagingCases } from "./root-execution-queue-paging.cases.js";
import { rootQueueKeyCases } from "./root-execution-queue-key.cases.js";
import { ROOT_QUEUE_WATCH_CASES } from "./root-execution-queue-watch.cases.js";
import { queuedRoot as root } from "./queued-root.js";
import type { ContractTarget } from "./instance-context.js";

const claimNext = (queue: RootExecutionQueueRepository): Promise<QueuedRootExecution | undefined> =>
  queue.claimNextQueued();

const ROOT_QUEUE_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "a root is queued once, and read back as it was written",
    run: async ({ first, second }) => {
      const written = root("r-1", { ownerId: "owner-1", payload: "sealed" });

      expect(await first.enqueue(written)).toMatchObject({ kind: "enqueued" });

      expect(await second.findByTenantIdAndExecutionId("default", "r-1")).toEqual(written);
      expect(await second.findByTenantIdAndExecutionId("other", "r-1")).toBeUndefined();
    },
  },
  {
    name: "claimed once: of two instances one gets it, with its id and time",
    run: async ({ clock, first, second }) => {
      await first.enqueue(root("r-1"));
      await clock.advance(seconds(5));

      const claims = await Promise.all([claimNext(first), claimNext(second)]);

      const claimed = claims.filter((found) => found !== undefined);
      expect(claimed).toHaveLength(1);
      expect(claimed[0]).toMatchObject({
        status: ExecutionRecordStatus.Running,
        claimedAt: new Date("2026-01-05T09:00:05Z"),
      });
      expect(["instance-1", "instance-2"]).toContain(claimed[0]?.instanceId);
    },
  },
  {
    name: "the longest waiting root is claimed first, and a claimed one is not claimed again",
    run: async ({ first }) => {
      await first.enqueue(root("r-late", { queuedAt: new Date("2026-01-05T09:00:09Z") }));
      await first.enqueue(root("r-early", { queuedAt: new Date("2026-01-05T09:00:01Z") }));

      expect(await claimNext(first)).toMatchObject({ executionId: "r-early" });
      expect(await claimNext(first)).toMatchObject({ executionId: "r-late" });
      expect(await claimNext(first)).toBeUndefined();
    },
  },
  {
    name: "a claim lost is queued again only for the claim it was: the claimed time must match",
    run: async ({ clock, first, second }) => {
      await first.enqueue(root("r-1"));
      const claim = await claimNext(first);
      await clock.advance(seconds(1));

      expect(
        await first.requeueIfClaimed("default", "r-1", new Date("2026-01-05T09:00:00.5Z")),
      ).toBe(false);
      expect(await first.requeueIfClaimed("default", "r-1", claim?.claimedAt ?? new Date(0))).toBe(
        true,
      );
      expect(await first.requeueIfClaimed("default", "r-1", claim?.claimedAt ?? new Date(0))).toBe(
        false,
      );

      expect(await claimNext(second)).toMatchObject({
        executionId: "r-1",
        instanceId: "instance-2",
      });
    },
  },
  {
    name: "a sweep ends a claim of a dead worker, only for the claim it was: the claimed time must match, also as read back from JSON",
    run: async ({ clock, first, second }) => {
      await first.enqueue(root("r-1"));
      const claim = await claimNext(first);
      await clock.advance(seconds(1));
      const claimedAt = claim?.claimedAt ?? new Date(0);
      // a store that keeps JSON hands the time back as text: the same instant, parsed, is the same claim
      const parsed = new Date(JSON.parse(JSON.stringify(claimedAt)) as string);
      const { Answered, Cancelled } = ExecutionRecordStatus;

      expect(
        await second.completeIfClaimed(
          "default",
          "r-1",
          new Date("2026-01-05T09:00:00.5Z"),
          Answered,
        ),
      ).toBe(false);
      expect(await second.completeIfClaimed("default", "r-1", parsed, Cancelled)).toBe(true);
      expect(await second.completeIfClaimed("default", "r-1", parsed, Answered)).toBe(false);
      expect(await first.findByTenantIdAndExecutionId("default", "r-1")).toMatchObject({
        status: Cancelled,
        endedAt: expect.any(Date) as Date,
      });
      expect(await first.countByStatus()).toMatchObject({ running: 0, queued: 0 });
      // a queued row is no claim, and a root with no claim is not ended
      await first.enqueue(root("r-2"));
      expect(await second.completeIfClaimed("default", "r-2", claimedAt, Answered)).toBe(false);
    },
  },
  {
    name: "only its claimer ends a root, and an ended root is not claimed or ended again",
    run: async ({ first, second }) => {
      await first.enqueue(root("r-1"));
      await claimNext(first);
      const { Answered, Paused } = ExecutionRecordStatus;

      expect(await second.completeByTenantIdAndExecutionId("default", "r-1", Answered)).toBe(false);
      expect(await first.completeByTenantIdAndExecutionId("default", "r-1", Paused)).toBe(true);
      expect(await first.completeByTenantIdAndExecutionId("default", "r-1", Answered)).toBe(false);

      expect(await second.findByTenantIdAndExecutionId("default", "r-1")).toMatchObject({
        status: Paused,
        endedAt: expect.any(Date) as Date,
      });
      expect(await claimNext(second)).toBeUndefined();
    },
  },
  {
    name: "a withdrawal takes the queued roots of a thread and nothing else: a claimed root stays",
    run: async ({ first, second }) => {
      await first.enqueue(root("r-1", { queuedAt: new Date("2026-01-05T09:00:01Z") }));
      await first.enqueue(root("r-2", { queuedAt: new Date("2026-01-05T09:00:02Z") }));
      await first.enqueue(
        root("r-3", { threadId: "thread-2", queuedAt: new Date("2026-01-05T09:00:03Z") }),
      );
      await claimNext(first);

      const withdrawn = await second.withdrawQueuedByThread("default", "thread-1");

      expect(withdrawn.map((one) => one.executionId)).toEqual(["r-2"]);
      expect(await second.findByTenantIdAndExecutionId("default", "r-2")).toBeUndefined();
      expect(await second.findByTenantIdAndExecutionId("default", "r-1")).toMatchObject({
        status: ExecutionRecordStatus.Running,
      });
      expect(await second.findByTenantIdAndExecutionId("default", "r-3")).toMatchObject({
        status: ExecutionRecordStatus.Queued,
      });
      expect(await second.withdrawQueuedByThread("other", "thread-2")).toEqual([]);
    },
  },
  {
    name: "the open roots of a thread are its queued and its claimed ones: none of another thread or tenant, none that is over",
    run: async ({ first, second }) => {
      const elsewhere = { "r-4": { threadId: "thread-2" }, "r-5": { tenantId: "other" } };
      for (const [at, id] of (["r-1", "r-2", "r-3", "r-4", "r-5"] as const).entries()) {
        const fields = id === "r-4" || id === "r-5" ? elsewhere[id] : {};
        const queuedAt = new Date(Date.UTC(2026, 0, 5, 9, 0, at));
        await first.enqueue(root(id, { queuedAt, ...fields }));
      }
      expect((await claimNext(first))?.executionId).toBe("r-1");
      await first.completeByTenantIdAndExecutionId(
        "default",
        "r-1",
        ExecutionRecordStatus.Answered,
      );
      expect((await claimNext(first))?.executionId).toBe("r-2");

      const open = await second.findOpenByThread("default", "thread-1");

      const byId = open.map(({ executionId, status }) => [executionId, status]).sort();
      expect(byId).toEqual([
        ["r-2", ExecutionRecordStatus.Running],
        ["r-3", ExecutionRecordStatus.Queued],
      ]);
      await second.withdrawQueuedByThread("default", "thread-1");
      expect(
        (await second.findOpenByThread("default", "thread-1")).map((one) => one.executionId),
      ).toEqual(["r-2"]);
    },
  },
  {
    name: "a claim and a withdrawal of one root never both win",
    run: async ({ first, second }) => {
      await first.enqueue(root("r-1"));

      const [claimed, withdrawn] = await Promise.all([
        claimNext(first),
        second.withdrawQueuedByExecutionId("default", "r-1"),
      ]);

      expect(claimed !== undefined).toBe(!withdrawn);
      expect(await second.withdrawQueuedByExecutionId("default", "r-1")).toBe(false);
    },
  },
  {
    name: "the claimed roots are listed a page at a time, in key order",
    run: async ({ first }) => {
      for (const id of ["r-1", "r-2", "r-3"]) await first.enqueue(root(id));
      for (let count = 0; count < 3; count += 1) await claimNext(first);
      await first.enqueue(root("r-4"));

      const page = await first.findRunningByStatus(2);
      const rest = await first.findRunningByStatus(2, page.nextCursor);

      expect(page.items.map((one) => one.executionId)).toEqual(["r-1", "r-2"]);
      expect(page.nextCursor).toBeDefined();
      expect(rest.items.map((one) => one.executionId)).toEqual(["r-3"]);
      expect(rest.nextCursor).toBeUndefined();
    },
  },
  {
    name: "its depth counts every queued and running row once, with the oldest still queued",
    run: async ({ first }) => {
      expect(await first.countByStatus()).toEqual({
        queued: 0,
        running: 0,
        oldestQueuedAt: undefined,
      });
      await first.enqueue(root("r-1", { queuedAt: new Date("2026-01-05T09:00:01Z") }));
      await first.enqueue(root("r-2", { queuedAt: new Date("2026-01-05T09:00:07Z") }));
      await first.enqueue(root("r-3", { queuedAt: new Date("2026-01-05T09:00:09Z") }));
      await claimNext(first);

      expect(await first.countByStatus()).toEqual({
        queued: 2,
        running: 1,
        oldestQueuedAt: new Date("2026-01-05T09:00:07Z"),
      });
    },
  },
];

/**
 * `RootExecutionQueueRepository` (#1614, ADR-0045): a root is queued once and claimed once (of two instances exactly one
 * gets it), the longest waiting first; only its claimer ends it; a lost claim is queued again for that very claim; a
 * withdrawal and a claim of one root never both win; a business key replays its first root, refuses another input and
 * runs out; a claim takes only what its build may start (#1465); a store's watch (#1614, optional) wakes an instance when
 * any instance queues a root.
 */
export function rootExecutionQueueContract(
  target: ContractTarget<RootExecutionQueueRepository>,
): void {
  const cases = [
    ...ROOT_QUEUE_CASES,
    ...rootQueueKeyCases(),
    ...rootQueueBuildCases(),
    ...rootQueueCodecCases(),
    ...rootQueueEdgeCases(),
    ...rootQueuePagingCases(),
    ...ROOT_QUEUE_WATCH_CASES,
  ];
  registerContract("root execution queue contract", target, [{ cases }], pingOf);
}
