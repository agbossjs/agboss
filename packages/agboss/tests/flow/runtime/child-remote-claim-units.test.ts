/**
 * #1356 (mutation shard `once-child`): the claim timeout of an `OtherWorker` child on its own — when a parent gives its
 * child up (only an `OtherWorker` child that is still queued, once it waited the timeout, and only if the queue still
 * has it to withdraw), what the parent's step fails with, and the claim that won the race, which the parent reads again.
 */
import { describe, expect, it, vi } from "vitest";
import { withBuild } from "../../../src/application/instance-own-build.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { ChildPlacement } from "../../../src/flow/child-placement.js";
import type { RemoteChildren } from "../../../src/flow/runtime/remote/remote-child.js";
import {
  assertNotResting,
  lostToClaim,
  savedChild,
} from "../../../src/flow/runtime/remote/remote-claim.js";
import type { QueuedChildExecution } from "../../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";

const NOW = new Date("2026-01-01T00:00:10.000Z");

const siteOf = (
  withdraw: (tenant: string, execution: string) => Promise<boolean>,
  changes: Record<string, unknown> = {},
) =>
  ({
    placement: ChildPlacement.OtherWorker,
    tenantId: "acme",
    executionId: "child-1",
    workflow: "vendor-check-workflow",
    children: {
      clock: { now: () => NOW },
      claimTimeout: 5000,
      queue: { withdrawByTenantIdAndExecutionIdIfQueued: withdraw },
    },
    ...changes,
  }) as never;

const rowOf = (queuedAt: Date, status = ExecutionRecordStatus.Queued) =>
  ({ status, queuedAt }) as never;

const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("#1286 D9: the claim timeout of an OtherWorker child", () => {
  it.each([
    [ChildPlacement.AnyWorker],
    [ChildPlacement.CurrentProcess],
    [ChildPlacement.IsolatedWorker],
  ])("a child of placement %s is never given up", async (placement) => {
    const withdraw = vi.fn(() => Promise.resolve(true));

    const lost = await lostToClaim(siteOf(withdraw, { placement }), rowOf(new Date(0)));

    expect(lost).toBe(false);
    expect(withdraw).not.toHaveBeenCalled();
  });

  it.each([
    [ExecutionRecordStatus.Running],
    [ExecutionRecordStatus.Answered],
    [ExecutionRecordStatus.Paused],
  ])("a child that is %s, no longer queued, is not withdrawn", async (status) => {
    const withdraw = vi.fn(() => Promise.resolve(true));

    const lost = await lostToClaim(siteOf(withdraw), rowOf(new Date(0), status));

    expect(lost).toBe(false);
    expect(withdraw).not.toHaveBeenCalled();
  });

  it("a child that waited less than the timeout is left; one at the timeout, or past it, is withdrawn", async () => {
    const withdraw = vi.fn(() => Promise.resolve(true));
    const queuedAt = (waited: number) => new Date(NOW.getTime() - waited);

    expect(await lostToClaim(siteOf(withdraw), rowOf(queuedAt(4999)))).toBe(false);
    expect(withdraw).not.toHaveBeenCalled();
    expect(await failureOf(lostToClaim(siteOf(withdraw), rowOf(queuedAt(5000))))).toBeInstanceOf(
      StepError.ChildWorkerUnavailable,
    );
    expect(await failureOf(lostToClaim(siteOf(withdraw), rowOf(queuedAt(9000))))).toBeInstanceOf(
      StepError.ChildWorkerUnavailable,
    );
    expect(withdraw).toHaveBeenCalledTimes(2);
    expect(withdraw).toHaveBeenCalledWith("acme", "child-1");
  });

  it("a claim that won the race is the parent's to read again: true, nothing thrown", async () => {
    const withdraw = vi.fn(() => Promise.resolve(false));

    expect(await lostToClaim(siteOf(withdraw), rowOf(new Date(NOW.getTime() - 6000)))).toBe(true);
    expect(withdraw).toHaveBeenCalledWith("acme", "child-1");
  });

  it("a child that was withdrawn fails its parent's step, naming the child, the workflow and the wait", async () => {
    const withdraw = vi.fn(() => Promise.resolve(true));

    const error = await failureOf(
      lostToClaim(siteOf(withdraw), rowOf(new Date(NOW.getTime() - 6000))),
    );

    expect(error).toBeInstanceOf(StepError.ChildWorkerUnavailable);
    expect(error).toMatchObject({
      childExecutionId: "child-1",
      workflow: "vendor-check-workflow",
      waitedMs: 6000,
      message:
        'Child workflow "vendor-check-workflow" (execution child-1) was claimed by no other worker in 6000 ms: ChildPlacement.OtherWorker never runs on the instance that launched it',
      details: { childExecutionId: "child-1", workflow: "vendor-check-workflow", waitedMs: 6000 },
    });
  });
});

describe("#1614: the snapshot a queued child names", () => {
  /** What the child runs with: its tenant's weight goes into the row (#1616). */
  const run = { initial: { contexts: { tenant: { weight: 1 } } } } as never;

  /** A child's site whose queue and snapshot tell the order they are asked in. */
  const asked = (isQueued: boolean, keepSnapshot?: RemoteChildren["keepSnapshot"]) => {
    const calls: string[] = [];
    const site = siteOf(() => Promise.resolve(false), {
      checkpointer: {
        serde: { dumpsTyped: () => Promise.resolve(["json", new Uint8Array()]) },
      },
      children: {
        clock: { now: () => NOW },
        queue: {
          saveIfAbsent: () => {
            calls.push("row");
            return Promise.resolve(isQueued);
          },
        },
        ...(keepSnapshot === undefined
          ? {}
          : {
              keepSnapshot: (child: QueuedChildExecution) => {
                calls.push("snapshot");
                return keepSnapshot(child);
              },
            }),
      },
    });
    return { calls, site };
  };

  it("is looked after once the row is there, never before it", async () => {
    const { calls, site } = asked(true, () => Promise.resolve());

    expect(await savedChild(site, run)).toBe(true);
    expect(calls).toEqual(["row", "snapshot"]);
  });

  it("is looked after for a child that was queued before too; an instance with no build looks after none", async () => {
    const before = asked(false, () => Promise.resolve());
    expect(await savedChild(before.site, run)).toBe(false);
    expect(before.calls).toEqual(["row", "snapshot"]);

    const plain = asked(true);
    expect(await savedChild(plain.site, run)).toBe(true);
    expect(plain.calls).toEqual(["row"]);
  });

  it("is the instance's own build's to keep; a store that does not answer fails no child, and the log says so", async () => {
    const keepSnapshot = vi.fn(() => Promise.resolve());
    const warn = vi.fn();
    const remoteChildren = {} as RemoteChildren;
    const parts = withBuild(
      { ownBuild: { keepSnapshot, log: { warn } } as never, infrastructure: {} as never },
      { remoteChildren },
    );
    const child = { tenantId: "default", executionId: "child-1" } as QueuedChildExecution;

    await parts.remoteChildren.keepSnapshot?.(child);
    expect(keepSnapshot).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();

    keepSnapshot.mockRejectedValueOnce(new Error("the store blinked"));
    await parts.remoteChildren.keepSnapshot?.(child);
    expect(warn.mock.calls).toEqual([
      [
        "child-queue.snapshot-unsaved",
        "child child-1 is queued; whether the snapshot of its build is stored is unknown, and without it another build cannot start the child: Error: the store blinked",
        { executionId: "child-1", tenantId: "default" },
      ],
    ]);
  });

  it("is nobody's to keep on an instance with no build", async () => {
    const parts = withBuild(
      { infrastructure: {} as never },
      { remoteChildren: {} as RemoteChildren },
    );

    await expect(
      parts.remoteChildren.keepSnapshot?.({} as QueuedChildExecution),
    ).resolves.toBeUndefined();
  });
});

describe("#1882: the wait of a parent whose tree lets no new step start", () => {
  const paused = new Error("paused");
  const running = rowOf(new Date(0), ExecutionRecordStatus.Running);
  const restingSite = (isIdle: () => Promise<boolean>) =>
    ({
      tenantId: "acme",
      executionId: "child-1",
      children: { isIdle, stoppedAfterStep: () => paused },
    }) as never;

  it("goes on while nothing stops the tree, nobody asked who runs the child", async () => {
    const isIdle = vi.fn(() => Promise.resolve(true));

    const site = { children: { isIdle, stoppedAfterStep: () => undefined } } as never;
    await expect(assertNotResting(site, running)).resolves.toBeUndefined();
    await expect(
      assertNotResting({ children: { isIdle } } as never, running),
    ).resolves.toBeUndefined();
    expect(isIdle).not.toHaveBeenCalled();
  });

  it("ends with the pause for a child still queued, nobody asked who runs it", async () => {
    const isIdle = vi.fn(() => Promise.resolve(false));

    await expect(assertNotResting(restingSite(isIdle), rowOf(new Date(0)))).rejects.toBe(paused);
    expect(isIdle).not.toHaveBeenCalled();
  });

  it("ends with the pause for a claimed child nobody runs, and waits on while a worker runs it", async () => {
    const isIdle = vi.fn(() => Promise.resolve(true));

    await expect(assertNotResting(restingSite(isIdle), running)).rejects.toBe(paused);
    expect(isIdle).toHaveBeenCalledExactlyOnceWith(running);
    await expect(
      assertNotResting(
        restingSite(() => Promise.resolve(false)),
        running,
      ),
    ).resolves.toBeUndefined();
  });
});
