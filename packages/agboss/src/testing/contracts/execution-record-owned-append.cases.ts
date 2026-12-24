import { expect } from "vitest";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { record, WORKFLOW } from "./execution-record-idle-sweep.cases.js";

/**
 * A record written for the owner the caller expects (review 0.1.4, C3): `append(turn, context, { ownerId })` compares the
 * thread's owner and workflow with what the caller expects in the very write that keeps the record, so a thread another owner
 * took (a swept one made again by someone else) is never written on, whichever way the caller got to it.
 */

const RUNNING = ExecutionRecordStatus.Running;

const CASES: readonly ContractCase<ExecutionRecordRepository>[] = [
  {
    name: "a record of the owner the caller expects is kept; another owner's thread, an unowned one for an owner and an owned one for none are refused, nothing written",
    run: async ({ first, second }) => {
      const owned = await first.createThread({
        workflow: WORKFLOW,
        tenantId: "default",
        ownerId: "ann",
      });
      const bare = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });

      await second.append(record(owned, "r1", RUNNING), undefined, { ownerId: "ann" });
      await second.append(record(bare, "r2", RUNNING), undefined, { ownerId: undefined });
      const refusals = await Promise.allSettled([
        second.append(record(owned, "r3", RUNNING), undefined, { ownerId: "bob" }),
        second.append(record(owned, "r4", RUNNING), undefined, { ownerId: undefined }),
        second.append(record(bare, "r5", RUNNING), undefined, { ownerId: "bob" }),
      ]);

      expect(refusals.map((one) => one.status)).toEqual(["rejected", "rejected", "rejected"]);
      for (const one of refusals)
        expect(one).toMatchObject({
          reason: expect.any(ExecutionError.ThreadOwnerMismatch) as unknown,
        });
      expect((await first.lastTurns("default", owned, 10)).map(({ runId }) => runId)).toEqual([
        "r1",
      ]);
      expect((await first.lastTurns("default", bare, 10)).map(({ runId }) => runId)).toEqual([
        "r2",
      ]);
    },
  },
  {
    name: "a thread swept and made again by another owner is refused for the first, and one that is gone is refused as an unknown thread",
    run: async ({ first, second }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });
      const cutoffs = new Map([[WORKFLOW, new Date("2100-01-01T00:00:00.000Z")]]);
      expect(await first.deleteIdleThreads(cutoffs, () => Promise.resolve(true))).toBe(1);

      await expect(
        second.append(record(thread, "gone", RUNNING), undefined, { ownerId: undefined }),
      ).rejects.toBeInstanceOf(ExecutionError.UnknownThread);
      await second.createThread({
        workflow: WORKFLOW,
        tenantId: "default",
        threadId: thread,
        ownerId: "bob",
      });

      await expect(
        second.append(record(thread, "late", RUNNING), undefined, { ownerId: undefined }),
      ).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
      expect(await first.lastTurns("default", thread, 10)).toEqual([]);
    },
  },
  {
    name: "a thread id of another workflow is kept as it is, swept or not: never made again for the asker, nothing told of its owner",
    run: async ({ first, second }) => {
      const at = { tenantId: "default", threadId: "t-of-another-workflow" };
      await first.createThread({ ...at, workflow: WORKFLOW, ownerId: "ann" });
      const asked = async (): Promise<void> => {
        for (const ownerId of ["ann", "bob", undefined])
          expect(await second.createThread({ ...at, workflow: "other-workflow", ownerId })).toBe(
            at.threadId,
          );
        expect(
          await second.threadOwner("other-workflow", at.tenantId, at.threadId),
        ).toBeUndefined();
      };

      await asked();
      expect(await first.threadOwner(WORKFLOW, at.tenantId, at.threadId)).toEqual({ owner: "ann" });
      const cutoffs = new Map([[WORKFLOW, new Date("2100-01-01T00:00:00.000Z")]]);
      expect(await first.deleteIdleThreads(cutoffs, () => Promise.resolve(true))).toBe(1);
      await asked();
      expect(await first.threadOwner(WORKFLOW, at.tenantId, at.threadId)).toEqual({
        owner: "ann",
        isSwept: true,
      });
    },
  },
  {
    name: "a record of another workflow than its thread's is refused",
    run: async ({ first }) => {
      const thread = await first.createThread({ workflow: WORKFLOW, tenantId: "default" });

      await expect(
        first.append({ ...record(thread, "x", RUNNING), workflow: "other-workflow" }, undefined, {
          ownerId: undefined,
        }),
      ).rejects.toBeInstanceOf(ExecutionError.UnknownThread);
    },
  },
];

export const executionRecordOwnedAppendCases = (): ContractGroup<ExecutionRecordRepository> => ({
  title: "a record written for the owner expected",
  cases: CASES,
});
