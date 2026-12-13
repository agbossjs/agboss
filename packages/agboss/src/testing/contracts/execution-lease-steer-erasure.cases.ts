import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import { ErasureInProgressError } from "../../core/erasure-errors.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import {
  steerRecordingOf as recordingOf,
  steerRefusedWithNothingWritten as refusedWithNothingWritten,
  STEER_TREE as TREE,
} from "./execution-lease-steer.cases.js";

type Instances = ContractInstances<ExecutionLeaseRepository>;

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
  {
    name: "#1529: an erasure of the owner the row keeps blocks a steer that names another owner, and one of the owner the steer names blocks it on a row of another",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.claimExecutionId({
        executionId: TREE.rootExecutionId,
        tenantId: TREE.tenantId,
        ownerId: "owner-kept",
        threadId: "thread-kept",
      });
      await second.openErasure({
        jobId: "job-kept",
        selector: { kind: ErasureKind.Owner, tenantId: TREE.tenantId, ownerId: "owner-kept" },
        options: "{}",
      });
      await expect(first.recordSteer(TREE, recordingOf("s-1"))).rejects.toBeInstanceOf(
        ErasureInProgressError,
      );
      await second.cancelErasure("job-kept");

      await second.openErasure({
        jobId: "job-given",
        selector: { kind: ErasureKind.Owner, tenantId: TREE.tenantId, ownerId: "owner-1" },
        options: "{}",
      });
      await expect(first.recordSteer(TREE, recordingOf("s-2"))).rejects.toBeInstanceOf(
        ErasureInProgressError,
      );
      await second.cancelErasure("job-given");

      // a thread's erasure the same way: the row's thread blocks a steer that names another
      await second.openErasure({
        jobId: "job-thread",
        selector: { kind: ErasureKind.Thread, tenantId: TREE.tenantId, threadId: "thread-kept" },
        options: "{}",
      });
      await expect(first.recordSteer(TREE, recordingOf("s-3"))).rejects.toBeInstanceOf(
        ErasureInProgressError,
      );
      await second.cancelErasure("job-thread");

      expect(await first.pendingSteerOf(TREE)).toBeUndefined();
      expect((await first.recordSteer(TREE, recordingOf("s-4"))).superseded).toBeUndefined();
    },
  },
];
