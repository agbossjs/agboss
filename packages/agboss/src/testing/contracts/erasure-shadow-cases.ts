import { expect } from "vitest";
import { eraseDataIn } from "../../app/erase-data.js";
import { ErasureKind, type ErasureScope } from "../../infrastructure/execution-erasure.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import type { ErasureCase } from "./erasure-cases.js";
import { SUBJECTS, type ErasureContractTarget, type Subject } from "./erasure-data.js";
import { crashing } from "./erasure-fault-cases.js";
import { plantAll } from "./erasure-plant.js";
import { erased, inWorld, type Case } from "./erasure-world.js";
import { queuedRoot } from "./queued-root.js";

/**
 * A queued shadow (#1665) in an erasure: it holds its source's input under an execution id nobody else knows, so the queue saves it
 * only while its source's tree and scope are clear, and gives its own tree the source's owner and thread in the same transaction —
 * an erasure of any of them then finds the shadow's tree, cancels it, waits for it and erases it like the others.
 */

const shadowOf = (subject: Subject, executionId: string, namesOwner = true): QueuedRootExecution =>
  queuedRoot(executionId, {
    tenantId: subject.tenantId,
    ...(namesOwner ? { ownerId: subject.ownerId } : {}),
    threadId: subject.threadId,
    payload: '{"input":"mirrored"}',
    experimentId: "exp-1",
    variantId: "v1",
    isShadowDryRun: true,
    sourceExecutionId: subject.rootExecutionId,
  });

const shadowCase = (
  target: ErasureContractTarget,
  name: string,
  body: (world: Case, queue: RootExecutionQueueRepository) => Promise<void>,
): ErasureCase => ({
  name: `a shadow of an experiment: ${name}`,
  run: () =>
    inWorld(target, async (world) => {
      const queue = world.world.stores.rootQueue;
      if (queue === undefined) {
        expect(queue).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      await body(world, queue);
    }),
});

const ownerOf = ({ tenantId, ownerId }: Subject): { tenantId: string; ownerId: string } => ({
  tenantId,
  ownerId,
});

/** The three scopes that reach a tree of `subject`. */
const scopesOf = ({ tenantId, ownerId, threadId }: Subject): readonly ErasureScope[] => [
  { kind: ErasureKind.Owner, tenantId, ownerId },
  { kind: ErasureKind.Thread, tenantId, threadId },
  { kind: ErasureKind.Tenant, tenantId },
];

/** A shadow saved before an erasure. */
const savedCases = (target: ErasureContractTarget, first: Subject): readonly ErasureCase[] => [
  shadowCase(
    target,
    "its tree is one of its source's owner, of its thread and of its tenant, though the shadow does not name the owner",
    async ({ world }, queue) => {
      expect(await queue.enqueue(shadowOf(first, "shadow-1", false))).toMatchObject({
        kind: "enqueued",
        row: { sourceExecutionId: first.rootExecutionId, ownerId: first.ownerId },
      });

      for (const scope of scopesOf(first)) {
        const { items } = await world.stores.leases.treesOfScope(scope, { limit: 100 });
        const trees = items.map((tree) => tree.rootExecutionId);
        expect(trees, scope.kind).toContain("shadow-1");
      }
    },
  ),
  shadowCase(
    target,
    "one saved before the erasure goes with it, and its id is refused from then on",
    async (world, queue) => {
      await queue.enqueue(shadowOf(first, "shadow-1", false));
      await erased(world, ownerOf(first));

      expect(await queue.findByTenantIdAndExecutionId(first.tenantId, "shadow-1")).toBeUndefined();
      expect(
        await queue.enqueue({ ...shadowOf(first, "shadow-1"), sourceExecutionId: "new-tree" }),
      ).toStrictEqual({ kind: "erased" });
    },
  ),
];

/** A shadow that comes while an erasure of its source runs, or behind it. */
const refusedCases = (
  target: ErasureContractTarget,
  first: Subject,
  second: Subject,
): readonly ErasureCase[] => [
  shadowCase(
    target,
    "is not saved while an unfinished erasure covers its source, another owner's is",
    async (world, queue) => {
      await expect(eraseDataIn(crashing(world, 0), ownerOf(first))).rejects.toThrow(
        "the instance died",
      );

      expect(await queue.enqueue(shadowOf(first, "shadow-1"))).toStrictEqual({ kind: "erased" });
      expect(await queue.enqueue(shadowOf(first, "shadow-2", false))).toStrictEqual({
        kind: "erased",
      });
      for (const id of ["shadow-1", "shadow-2"])
        expect(await queue.findByTenantIdAndExecutionId(first.tenantId, id), id).toBeUndefined();
      expect(await queue.enqueue(shadowOf(second, "shadow-3"))).toMatchObject({ kind: "enqueued" });
    },
  ),
  shadowCase(target, "is not saved behind an erasure that completed", async (world, queue) => {
    await erased(world, ownerOf(first));

    expect(await queue.enqueue(shadowOf(first, "shadow-1"))).toStrictEqual({ kind: "erased" });
    expect(await queue.findByTenantIdAndExecutionId(first.tenantId, "shadow-1")).toBeUndefined();
  }),
];

/** The cases of a queued shadow for `target`. */
export const erasureShadowCases = (target: ErasureContractTarget): readonly ErasureCase[] => {
  const [first, second] = SUBJECTS;
  if (first === undefined || second === undefined) throw new Error("the plan has no two subjects");
  return [...savedCases(target, first), ...refusedCases(target, first, second)];
};
