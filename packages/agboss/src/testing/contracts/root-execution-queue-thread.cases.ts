import { expect } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import { queuedRoot, rootsOfThread } from "./queued-root.js";

/**
 * Whose roots a thread's calls reach (#1609): a root is queued before its thread is there, so roots of two owners, two workflows
 * and two tenants may wait on one thread id. `findOpenByThread` compares all of them in its own statement, and
 * a cancel withdraws what it finds, each by its id: a root found for the wrong caller is a root that caller ends.
 */

/** One root per owner, workflow and tenant, all on `thread-1`; one on another thread. Each with a time of its own, in this order. */
const ROOTS = {
  mine: { ownerId: "me" },
  theirs: { ownerId: "them" },
  "of-no-owner": {},
  "other-workflow": { ownerId: "me", workflow: "other-workflow" },
  "other-tenant": { ownerId: "me", tenantId: "other" },
  "other-thread": { ownerId: "me", threadId: "thread-2" },
} as const satisfies Readonly<Record<string, Partial<QueuedRootExecution>>>;

type RootId = keyof typeof ROOTS;
const IDS = Object.keys(ROOTS) as readonly RootId[];

/** Whose roots are asked for, and which of `ROOTS` they are. */
const CALLS = [
  ["an owner's", { ownerId: "me" }, ["mine"]],
  ["those of no owner", { ownerId: undefined }, ["of-no-owner"]],
  ["any owner's", { ownerId: undefined, anyOwner: true }, ["mine", "of-no-owner", "theirs"]],
  ["another workflow's", { ownerId: "me", workflow: "other-workflow" }, ["other-workflow"]],
  ["another tenant's", { ownerId: "me", tenantId: "other" }, ["other-tenant"]],
  ["an owner's who has none", { ownerId: "nobody" }, []],
] as const;

const tenantOf = (id: RootId): string => (id === "other-tenant" ? "other" : "default");

/** Every root of `ROOTS` queued: without a business key, or each with its own. */
async function queueAll(queue: RootExecutionQueueRepository, isKeyed: boolean): Promise<void> {
  for (const [at, id] of IDS.entries()) {
    const queuedAt = new Date(Date.UTC(2026, 0, 5, 9, 0, at));
    const key = { idempotencyKeyDigest: `key-${id}`, fingerprint: "print-1" };
    await queue.enqueue(
      queuedRoot(id, { queuedAt, ...ROOTS[id], ...(isKeyed ? { ...key, ...FOREVER } : {}) }),
    );
  }
}

const FOREVER = { idempotencyExpiresAt: null };

const idsOf = (rows: readonly QueuedRootExecution[]): readonly string[] =>
  rows.map((row) => row.executionId).sort();

/** The roots that still wait, by id. */
async function waiting(queue: RootExecutionQueueRepository): Promise<readonly string[]> {
  const rows = await Promise.all(
    IDS.map((id) => queue.findByTenantIdAndExecutionId(tenantOf(id), id)),
  );
  return idsOf(rows.flatMap((row) => (row?.status === ExecutionRecordStatus.Queued ? [row] : [])));
}

const without = (gone: readonly string[]): readonly string[] =>
  IDS.filter((id) => !gone.includes(id)).sort();

const FIXED_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  {
    name: "the open roots of a thread are its queued and its claimed ones: none of another thread or tenant, none that is over",
    run: async ({ first, second }) => {
      const elsewhere = { "r-4": { threadId: "thread-2" }, "r-5": { tenantId: "other" } };
      for (const [at, id] of (["r-1", "r-2", "r-3", "r-4", "r-5"] as const).entries()) {
        const fields = id === "r-4" || id === "r-5" ? elsewhere[id] : {};
        const queuedAt = new Date(Date.UTC(2026, 0, 5, 9, 0, at));
        await first.enqueue(queuedRoot(id, { queuedAt, ...fields }));
      }
      expect((await first.claimNextQueued())?.executionId).toBe("r-1");
      await first.completeByTenantIdAndExecutionId(
        "default",
        "r-1",
        ExecutionRecordStatus.Answered,
      );
      expect((await first.claimNextQueued())?.executionId).toBe("r-2");

      const open = await second.findOpenByThread(rootsOfThread());

      const byId = open.map(({ executionId, status }) => [executionId, status]).sort();
      expect(byId).toEqual([
        ["r-2", ExecutionRecordStatus.Running],
        ["r-3", ExecutionRecordStatus.Queued],
      ]);
      for (const id of ["r-2", "r-3"]) await second.withdrawQueuedByExecutionId("default", id);
      expect(idsOf(await second.findOpenByThread(rootsOfThread()))).toEqual(["r-2"]);
    },
  },
  {
    name: "a claim and a withdrawal of one root never both win",
    run: async ({ first, second }) => {
      await first.enqueue(queuedRoot("r-1"));

      const [claimed, withdrawn] = await Promise.all([
        first.claimNextQueued(),
        second.withdrawQueuedByExecutionId("default", "r-1"),
      ]);

      expect(claimed !== undefined).toBe(!withdrawn);
      expect(await second.withdrawQueuedByExecutionId("default", "r-1")).toBe(false);
    },
  },
];

export const rootQueueThreadCases = (): readonly ContractCase<RootExecutionQueueRepository>[] => [
  ...CALLS.flatMap(([whose, fields, expected]) =>
    [false, true].map((isKeyed) => ({
      name: `roots of two owners, workflows and tenants wait on one thread id${isKeyed ? ", each with a business key" : ""}: ${whose} are found and withdrawn, every other one still waits (#1609)`,
      run: async ({
        first,
        second,
      }: Parameters<ContractCase<RootExecutionQueueRepository>["run"]>[0]) => {
        await queueAll(first, isKeyed);

        const open = await second.findOpenByThread(rootsOfThread(fields));
        expect(idsOf(open)).toEqual(expected);
        expect(open.map((row) => row.payload)).toEqual(expected.map(() => queuedRoot("r").payload));
        for (const { tenantId, executionId } of open)
          expect(await second.withdrawQueuedByExecutionId(tenantId, executionId)).toBe(true);

        expect(await waiting(first)).toEqual(without(expected));
        expect(await first.findOpenByThread(rootsOfThread(fields))).toEqual([]);
      },
    })),
  ),
  ...FIXED_CASES,
];
