import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import type { SteerRecording } from "../../infrastructure/execution-steer.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { InterruptMode } from "../../app/interrupt-types.js";
import { ErasureInProgressError } from "../../core/erasure-errors.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";

type Instances = ContractInstances<ExecutionLeaseRepository>;

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;

/** A recording of the directive `steerId` for `TREE`, by `ops-lead`. */
const recordingOf = (steerId: string, targetAgent?: string): SteerRecording => ({
  steer: {
    steerId,
    maskedInstruction: `answer in bullet points (${steerId})`,
    createdAt: "2026-12-13T10:00:00.000Z",
    ...(targetAgent === undefined ? {} : { targetAgent }),
  },
  ownerId: "owner-1",
  transition: {
    tenantId: TREE.tenantId,
    threadId: "thread-1",
    actor: "ops-lead",
    reason: `steer ${steerId}`,
  },
});

/** Every refusal leaves the pending directive as it was: nothing of the refused call is written. */
async function refusedWithNothingWritten(
  store: ExecutionLeaseRepository,
  error: abstract new (...args: never[]) => Error,
): Promise<void> {
  const before = await store.pendingSteerOf(TREE);
  await expect(store.recordSteer(TREE, recordingOf("refused"))).rejects.toBeInstanceOf(error);
  expect(await store.pendingSteerOf(TREE)).toEqual(before);
}

/**
 * An operator's pending directive on a tree's fence row (#1529, `recordSteer` / `pendingSteerOf` /
 * `claimSteer` / `clearSteer`): durable once recorded and read by every instance, at most one per tree — a
 * new one replaces it, returning the replaced one when nobody had claimed it —, claimed by exactly one call
 * key (a replay of that key reads it again, any other key gets nothing), cleared only by its own id, and
 * refused with nothing written for an erased, erasure-blocked, cancelled, stopped or held tree. No lease
 * operation: a steer before the first `acquire` leaves that acquire token 1 and no takeover.
 */
export const LEASE_STEER_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1529: pendingSteerOf is empty for a tree never steered; a recorded directive is read by both instances as written, unclaimed — and is no lease operation",
    run: async ({ first, second }: Instances): Promise<void> => {
      expect(await first.pendingSteerOf(TREE)).toBeUndefined();

      expect(await second.recordSteer(TREE, recordingOf("s-1", "research-agent"))).toEqual({});

      const expected = { ...recordingOf("s-1", "research-agent").steer };
      expect(await first.pendingSteerOf(TREE)).toEqual(expected);
      expect(await second.pendingSteerOf(TREE)).toEqual(expected);
      expect(await first.pendingSteerOf({ ...TREE, rootExecutionId: "root-2" })).toBeUndefined();
      expect(await first.pendingSteerOf({ ...TREE, tenantId: "acme" })).toBeUndefined();
      const lease = await first.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30));
      expect(lease).toMatchObject({ token: 1 });
      expect(lease?.takenOverFrom).toBeUndefined();
    },
  },
  {
    name: "#1529: a second directive replaces an unclaimed one and returns it (superseded); one that replaces a claimed directive returns none",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.recordSteer(TREE, recordingOf("s-1"));

      const replaced = await second.recordSteer(TREE, recordingOf("s-2"));

      expect(replaced).toEqual({ superseded: { ...recordingOf("s-1").steer } });
      expect((await first.pendingSteerOf(TREE))?.steerId).toBe("s-2");
      await first.claimSteer(TREE, "s-2", "call-a");
      expect(await second.recordSteer(TREE, recordingOf("s-3"))).toEqual({});
      expect(await first.pendingSteerOf(TREE)).toEqual({ ...recordingOf("s-3").steer });
    },
  },
  {
    name: "#1529: a claim by one call key wins once — the same key claims again as a replay, another key and another steer id get nothing, and the claim is read by both instances",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.recordSteer(TREE, recordingOf("s-1"));

      const claimed = await second.claimSteer(TREE, "s-1", "call-a");
      const steer = { ...recordingOf("s-1").steer, claimKey: "call-a" };

      expect(claimed).toEqual({ steer, isFirst: true });
      expect(await first.claimSteer(TREE, "s-1", "call-a")).toEqual({ steer, isFirst: false });
      expect(await first.claimSteer(TREE, "s-1", "call-b")).toBeUndefined();
      expect(await first.claimSteer(TREE, "s-0", "call-a")).toBeUndefined();
      expect(await first.pendingSteerOf(TREE)).toEqual(steer);
      expect(await second.claimSteer({ ...TREE, tenantId: "acme" }, "s-1", "x")).toBeUndefined();
    },
  },
  {
    name: "#1529: of two calls claiming one directive at once from two instances, exactly one is first",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.recordSteer(TREE, recordingOf("s-1"));

      const claims = await Promise.all([
        first.claimSteer(TREE, "s-1", "call-a"),
        second.claimSteer(TREE, "s-1", "call-b"),
      ]);

      expect(claims.filter((claim) => claim?.isFirst === true)).toHaveLength(1);
      expect(claims.filter((claim) => claim === undefined)).toHaveLength(1);
      const winner = claims.find((claim) => claim !== undefined);
      expect((await second.pendingSteerOf(TREE))?.claimKey).toBe(winner?.steer.claimKey);
    },
  },
  {
    name: "#1529: clearSteer removes the directive only by its own id and returns it; a stale id clears nothing",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.recordSteer(TREE, recordingOf("s-1"));
      await first.recordSteer(TREE, recordingOf("s-2"));

      expect(await second.clearSteer(TREE, "s-1")).toBeUndefined();
      expect((await first.pendingSteerOf(TREE))?.steerId).toBe("s-2");
      expect(await second.clearSteer(TREE, "s-2")).toEqual({ ...recordingOf("s-2").steer });
      expect(await first.pendingSteerOf(TREE)).toBeUndefined();
      expect(await first.clearSteer(TREE, "s-2")).toBeUndefined();
    },
  },
  {
    name: "#1529: a tree being cancelled or stopped, or held by the framework, takes no directive — refused, nothing written",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.recordSteer(TREE, recordingOf("s-1"));
      await second.requestStop(TREE, InterruptMode.AfterStep);
      await refusedWithNothingWritten(first, ExecutionError.AlreadyTerminal);

      const other = { ...TREE, rootExecutionId: "root-2" };
      await second.requestCancel(other);
      await expect(first.recordSteer(other, recordingOf("s-2"))).rejects.toBeInstanceOf(
        ExecutionError.AlreadyTerminal,
      );
      expect(await first.pendingSteerOf(other)).toBeUndefined();

      const held = { ...TREE, rootExecutionId: "root-3" };
      await second.raiseFrameworkHold(held, { reason: HoldReason.CheckpointUnreadable });
      await expect(first.recordSteer(held, recordingOf("s-3"))).rejects.toBeInstanceOf(
        ExecutionError.Held,
      );
      expect(await first.pendingSteerOf(held)).toBeUndefined();
    },
  },
];

/**
 * The erasure's side of a pending directive (#1529, #1471): a steer is refused while an erasure blocks its
 * keys and for good once the tree is erased, and phase 2's `markErased` clears the directive — for a store
 * that implements the erasure's job and block state (the core's run them; the canary sweep covers the rest).
 */
export const LEASE_STEER_ERASURE_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1529: an erasure blocking the owner refuses the steer (ErasureInProgressError) and an erased tree refuses it for good (ExecutionError.Erased) — and markErased clears the pending directive",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.recordSteer(TREE, recordingOf("s-1"));
      await second.openErasure({
        jobId: "job-1",
        selector: { kind: ErasureKind.Owner, tenantId: TREE.tenantId, ownerId: "owner-1" },
        options: "{}",
      });
      await refusedWithNothingWritten(first, ErasureInProgressError);
      await second.cancelErasure("job-1");

      await second.markErased(TREE);

      expect(await first.pendingSteerOf(TREE)).toBeUndefined();
      await refusedWithNothingWritten(first, ExecutionError.Erased);
    },
  },
  {
    name: "#1529: a steer on a tree with no fence row yet keeps the owner and thread it names — an erasure by owner and by thread finds the tree, and its directive goes with markErased; a row's own keys are never replaced",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.recordSteer(TREE, recordingOf("s-1"));

      const byOwner = await second.treesOfScope(
        { kind: ErasureKind.Owner, tenantId: TREE.tenantId, ownerId: "owner-1" },
        { limit: 10 },
      );
      const byThread = await second.treesOfScope(
        { kind: ErasureKind.Thread, tenantId: TREE.tenantId, threadId: "thread-1" },
        { limit: 10 },
      );
      expect(byOwner.items.map((tree) => tree.rootExecutionId)).toEqual([TREE.rootExecutionId]);
      expect(byThread.items.map((tree) => tree.rootExecutionId)).toEqual([TREE.rootExecutionId]);
      await second.markErased({ ...TREE, ownerId: "owner-1", threadId: "thread-1" });
      expect(await first.pendingSteerOf(TREE)).toBeUndefined();

      const claimed = { ...TREE, rootExecutionId: "root-2" };
      await first.claimExecutionId({
        executionId: claimed.rootExecutionId,
        tenantId: TREE.tenantId,
        ownerId: "owner-0",
        threadId: "thread-0",
      });
      await first.recordSteer(claimed, recordingOf("s-2"));
      const kept = await second.treesOfScope(
        { kind: ErasureKind.Owner, tenantId: TREE.tenantId, ownerId: "owner-0" },
        { limit: 10 },
      );
      expect(kept.items).toEqual([
        expect.objectContaining({ ...claimed, ownerId: "owner-0", threadId: "thread-0" }),
      ]);
    },
  },
];
