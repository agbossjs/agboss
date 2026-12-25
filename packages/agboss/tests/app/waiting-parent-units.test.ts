/**
 * #1859 — what a waiting parent reads of its child's tree: the marks once a second for a tree however many of its children are
 * waited for, and whether nobody runs a child.
 */
import { describe, expect, it, vi } from "vitest";
import { childTreeOf } from "../../src/app/remote/waiting-parent.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";

const child = (rootExecutionId: string, tenantId = "acme") => ({ tenantId, rootExecutionId });
const row = (status: ExecutionRecordStatus): QueuedChildExecution => ({
  ...child("root-1"),
  executionId: "child-1",
  parentExecutionId: "root-1",
  rootWorkflow: "root",
  workflow: "child",
  depth: 2,
  status,
  run: "{}",
  queuedAt: new Date(0),
});

function treeOf(marks: object = {}) {
  const time = { now: 5_000 };
  const markedOf = vi.fn(() => Promise.resolve({ isCancelRequested: false, ...marks }));
  const isIdle = vi.fn(() => Promise.resolve(true));
  const tree = childTreeOf({
    leases: { markedOf },
    clock: { now: () => new Date(time.now) },
    isIdle,
  });
  return { tree, markedOf, isIdle, time };
}

describe("#1859: the marks a waiting parent reads", () => {
  it("the children of one tree share one read a second; another tree or tenant has its own", async () => {
    const { tree, markedOf, time } = treeOf();
    await Promise.all(Array.from({ length: 50 }, () => tree.seenRefusalOf(child("root-1"))));
    expect(markedOf).toHaveBeenCalledTimes(1);
    expect(markedOf).toHaveBeenCalledWith(child("root-1"));

    await tree.seenRefusalOf(child("root-2"));
    await tree.seenRefusalOf(child("root-1", "globex"));
    expect(markedOf).toHaveBeenCalledTimes(3);

    time.now = 5_999;
    await tree.seenRefusalOf(child("root-1"));
    expect(markedOf).toHaveBeenCalledTimes(3);
    time.now = 6_000;
    await tree.seenRefusalOf(child("root-1"));
    expect(markedOf).toHaveBeenCalledTimes(4);
  });

  it("a read that must be current is never the shared one", async () => {
    const { tree, markedOf } = treeOf();
    await tree.seenRefusalOf(child("root-1"));
    await tree.refusalOf(child("root-1"));
    expect(markedOf).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      { isCancelRequested: true, stop: { mode: "after-step" } },
      ExecutionCancelledError,
      "cancelled",
      true,
    ],
    [
      { stop: { mode: "after-step" }, pause: { mode: "immediate" } },
      ExecutionStoppedError,
      "stopped",
      false,
    ],
    [{ stop: { mode: "immediate" } }, ExecutionStoppedError, "stopped", true],
    [
      { hold: { reason: "x" }, pause: { mode: "after-step" } },
      ExecutionPausedError,
      "paused",
      true,
    ],
    [{ pause: { mode: "after-step" } }, ExecutionPausedError, "paused", false],
  ])("%j refuses with the strongest mark", async (marks, error, what, isImmediate) => {
    const refusal = await treeOf(marks).tree.refusalOf(child("root-1"));
    expect(refusal?.error.constructor).toBe(error);
    expect(refusal?.error.message).toBe(`the child's tree was ${what}`);
    expect(refusal).toMatchObject({ isImmediate });
    expect(refusal?.isUnread).toBeUndefined();
  });

  it("a tree without a mark refuses nothing; one that cannot be read refuses, and says that nothing is known", async () => {
    expect(await treeOf().tree.refusalOf(child("root-1"))).toBeUndefined();

    const { tree, markedOf } = treeOf();
    const down = new Error("down");
    markedOf.mockRejectedValue(down);
    const refusal = await tree.refusalOf(child("root-1"));
    expect(refusal).toMatchObject({ isUnread: true, isImmediate: false });
    expect(refusal?.error).toBeInstanceOf(ExecutionPausedError);
    expect(refusal?.error.message).toBe(
      "whether the child's tree is paused, stopped or cancelled could not be read",
    );
    expect(refusal?.error.cause).toBe(down);
  });
});

describe("#1859: whether nobody runs the child", () => {
  it("a queued child is at rest, nobody asked; a claimed one when no worker holds it (#1882)", async () => {
    const { tree, isIdle } = treeOf();
    expect(await tree.isAtRest(row(ExecutionRecordStatus.Queued))).toBe(true);
    expect(isIdle).not.toHaveBeenCalled();

    const running = row(ExecutionRecordStatus.Running);
    expect(await tree.isAtRest(running)).toBe(true);
    expect(isIdle).toHaveBeenCalledWith(running);
    isIdle.mockResolvedValue(false);
    expect(await tree.isAtRest(running)).toBe(false);
  });
});
