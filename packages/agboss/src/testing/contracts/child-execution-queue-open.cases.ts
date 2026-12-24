import { expect } from "vitest";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { queuedChild as child } from "./queued-child.js";

/** #1892: a claim put back by an update alone, and the open children a sweep pages through. */

const LATER = new Date("2026-01-05T09:00:07Z");

const claimedAtOf = async (queue: ChildExecutionQueueRepository): Promise<Date> => {
  const claimed = await queue.claimFirstByStatusQueuedOrderByDepthDesc();
  if (claimed?.claimedAt === undefined) throw new Error("no child was claimed");
  return claimed.claimedAt;
};

const idsOf = (page: { readonly items: readonly { readonly executionId: string }[] }) =>
  page.items.map(({ executionId }) => executionId);

type Instances = ContractInstances<ChildExecutionQueueRepository>;

export const QUEUE_OPEN_CASES: readonly ContractCase<ChildExecutionQueueRepository>[] = [
  {
    name: "requeue (#1892): a claim goes back as of the time given, with all it was queued with; any instance may do it, once",
    run: async ({ first, second }: Instances): Promise<void> => {
      const build = { buildId: "b-1", snapshotHash: "s-1", buildSequence: 3, entryKey: "w:p:n" };
      const queued = child("c-1", { run: '{"a":1}', excludeInstanceId: "instance-9", ...build });
      await first.saveIfAbsent(queued);
      const claimedAt = await claimedAtOf(first);

      expect(await second.requeueIfClaimed("default", "c-1", claimedAt, LATER)).toBe(true);
      expect(await second.requeueIfClaimed("default", "c-1", claimedAt, LATER)).toBe(false);

      const row = await first.findByTenantIdAndExecutionId("default", "c-1");
      expect(row).toEqual({
        ...queued,
        queuedAt: LATER,
        instanceId: undefined,
        claimedAt: undefined,
        endedAt: undefined,
        failure: undefined,
        placement: undefined,
      });
    },
  },
  {
    name: "requeue (#1892): a child whose tree ended and whose row was removed does not come back",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(child("c-1"));
      const claimedAt = await claimedAtOf(first);
      await second.deleteAllByTenantIdAndRootExecutionId("default", "root-1");

      expect(await first.requeueIfClaimed("default", "c-1", claimedAt, LATER)).toBe(false);

      expect(await second.findByTenantIdAndExecutionId("default", "c-1")).toBeUndefined();
      expect(await second.claimFirstByStatusQueuedOrderByDepthDesc()).toBeUndefined();
    },
  },
  {
    name: "requeue (#1892): another claim, another tenant's child and one that ended or paused stay as they are",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(child("c-1"));
      const claimedAt = await claimedAtOf(first);
      const statusOf = async () =>
        (await first.findByTenantIdAndExecutionId("default", "c-1"))?.status;

      expect(await first.requeueIfClaimed("default", "c-1", new Date(0), LATER)).toBe(false);
      expect(await first.requeueIfClaimed("acme", "c-1", claimedAt, LATER)).toBe(false);
      expect(await statusOf()).toBe(ExecutionRecordStatus.Running);

      const { Paused } = ExecutionRecordStatus;
      await first.completeByTenantIdAndExecutionId("default", "c-1", { status: Paused });
      expect(await first.requeueIfClaimed("default", "c-1", claimedAt, LATER)).toBe(false);
      expect(await statusOf()).toBe(Paused);
    },
  },
  {
    name: "open children (#1892): the queued and the running ones of every tenant and tree, page by page, each once",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(child("c-ended", { depth: 9 }));
      await claimedAtOf(first);
      const { Answered } = ExecutionRecordStatus;
      await first.completeByTenantIdAndExecutionId("default", "c-ended", { status: Answered });
      await first.saveIfAbsent(child("c-3", { rootExecutionId: "root-2", depth: 5 }));
      await claimedAtOf(first);
      await first.saveIfAbsent(child("c-1", { tenantId: "acme" }));
      await first.saveIfAbsent(child("c-2"));

      const head = await second.findOpen(2);
      const tail = await second.findOpen(2, head.nextCursor);

      expect(idsOf(head)).toEqual(["c-1", "c-2"]);
      expect(idsOf(tail)).toEqual(["c-3"]);
      expect(tail.nextCursor).toBeUndefined();
      // the ids alone: a sweep never reads what a child runs
      expect(tail.items).toStrictEqual([
        { tenantId: "default", executionId: "c-3", rootExecutionId: "root-2" },
      ]);
      expect(await second.findOpen(3)).toStrictEqual({ items: [...head.items, ...tail.items] });
    },
  },
  {
    name: "requeue (#1892): two instances put one claim back at once — one of them does",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(child("c-1"));
      const claimedAt = await claimedAtOf(first);

      const wins = await Promise.all(
        [first, second].map((queue) => queue.requeueIfClaimed("default", "c-1", claimedAt, LATER)),
      );

      expect(wins.sort()).toEqual([false, true]);
    },
  },
  {
    name: "requeue (#1892): a child claimed again since stays with its new claim, which can be put back itself",
    run: async ({ clock, first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(child("c-1"));
      const before = await claimedAtOf(first);
      await first.requeueIfClaimed("default", "c-1", before, LATER);
      await clock.advance(seconds(5));
      const now = await claimedAtOf(second);

      expect(await first.requeueIfClaimed("default", "c-1", before, LATER)).toBe(false);

      const row = await first.findByTenantIdAndExecutionId("default", "c-1");
      expect(row).toMatchObject({ status: ExecutionRecordStatus.Running, claimedAt: now });
      // the time as another read gives it names the claim as well
      const read = row?.claimedAt ?? new Date(0);
      expect(await first.requeueIfClaimed("default", "c-1", read, LATER)).toBe(true);
    },
  },
  {
    name: "requeue (#1892): a tree removed while its child is put back leaves no row, whichever is first",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(child("c-1"));
      const claimedAt = await claimedAtOf(first);

      await Promise.all([
        second.deleteAllByTenantIdAndRootExecutionId("default", "root-1"),
        first.requeueIfClaimed("default", "c-1", claimedAt, LATER),
      ]);

      expect(await first.findByTenantIdAndExecutionId("default", "c-1")).toBeUndefined();
    },
  },
  {
    name: "open children (#1892): one id in two tenants is two children, and a cursor whose own row is gone still goes on",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(child("c-1", { tenantId: "acme", rootExecutionId: "root-a" }));
      await first.saveIfAbsent(child("c-1", { tenantId: "beta", rootExecutionId: "root-b" }));
      await first.saveIfAbsent(child("c-2", { tenantId: "beta", rootExecutionId: "root-b" }));
      const head = await first.findOpen(1);
      expect(head.items).toStrictEqual([
        { tenantId: "acme", executionId: "c-1", rootExecutionId: "root-a" },
      ]);

      await second.deleteAllByTenantIdAndRootExecutionId("acme", "root-a");

      expect(await first.findOpen(5, head.nextCursor)).toStrictEqual({
        items: [
          { tenantId: "beta", executionId: "c-1", rootExecutionId: "root-b" },
          { tenantId: "beta", executionId: "c-2", rootExecutionId: "root-b" },
        ],
      });
    },
  },
];
