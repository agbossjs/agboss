/**
 * #1471 (ADR-0037) — the claim that fences an unstarted A2A task's id carries the task's owner and thread (its
 * context), so an erasure of either finds the tree; a refusal by an erasure block or by an erased tree is a
 * task that can never start.
 */
import { describe, expect, it } from "vitest";
import { claimedUnstarted } from "../../src/a2a/tasks/a2a-task-claim.js";
import {
  ExecutionCancelOutcome,
  type ExecutionCancelRequest,
} from "../../src/app/execution-control.js";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import type { ExecutionIdentity } from "../../src/infrastructure/execution-lease-contract.js";

const TASK = { taskId: "task-1", tenantId: "acme", ownerId: "dana", contextId: "ctx-1" };

const answering = (answer: () => boolean | Promise<boolean>) => {
  const claimed: ExecutionIdentity[] = [];
  const cancelled: ExecutionCancelRequest[] = [];
  return {
    claimed,
    cancelled,
    control: {
      cancelExecution: (request: ExecutionCancelRequest): Promise<ExecutionCancelOutcome> => {
        cancelled.push(request);
        return Promise.resolve(ExecutionCancelOutcome.AwaitingStart);
      },
      claimExecutionId: async (identity: ExecutionIdentity): Promise<boolean> => {
        claimed.push(identity);
        return answer();
      },
    },
  };
};

describe("#1471: the claim of an unstarted task's id", () => {
  it("names the task's owner and thread", async () => {
    const { control, claimed } = answering(() => true);
    expect(await claimedUnstarted(control, TASK)).toBe(true);
    expect(claimed).toStrictEqual([
      { executionId: "task-1", tenantId: "acme", ownerId: "dana", threadId: "ctx-1" },
    ]);
  });

  it("answers what the claim answers: false when the id was kept before", async () => {
    const kept = answering(() => false);
    expect(await claimedUnstarted(kept.control, TASK)).toBe(false);
    // the tree may be running: whether it is cancelled is the caller's
    expect(kept.cancelled).toEqual([]);
  });

  it("#1609: a claimed id's tree is marked cancelled, as its owner: a root queued under it later never runs", async () => {
    const { control, cancelled } = answering(() => true);
    await claimedUnstarted(control, TASK);
    expect(cancelled).toStrictEqual([
      { tenantId: "acme", rootExecutionId: "task-1", threadId: "ctx-1", ownerId: "dana" },
    ]);
  });

  it("an erasure block or an erased tree means no start can ever keep the id: fenced", async () => {
    const blocked = answering(() => {
      throw new ErasureInProgressError();
    });
    const erased = answering(() => {
      throw new ExecutionError.Erased({
        scopeKey: "claim",
        tenantId: "acme",
        leaseExecutionId: "task-1",
        rootExecutionId: "task-1",
        token: 0,
        effect: "claimExecutionId",
      });
    });
    expect(await claimedUnstarted(blocked.control, TASK)).toBe(true);
    expect(await claimedUnstarted(erased.control, TASK)).toBe(true);
  });

  it("any other failure of the store is not swallowed", async () => {
    const broken = answering(() => {
      throw new Error("store down");
    });
    await expect(claimedUnstarted(broken.control, TASK)).rejects.toThrow("store down");
  });
});
