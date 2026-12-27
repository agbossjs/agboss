/**
 * #1882: cross-process `AfterStep` park detection (`remote-child-parked.ts`) and `settledChildrenOf`
 * when a host has no settling callback (`children-settling.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionPausedError } from "../../../src/app/lease-stopped.js";
import { settledChildrenOf } from "../../../src/flow/runtime/remote/children-settling.js";
import {
  checkStoppedWaiting,
  childParkedKeyOf,
  didChildPark,
} from "../../../src/flow/runtime/remote/remote-child-parked.js";
import type { QueuedChildExecution } from "../../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";

const CLAIMED_AT = new Date("2026-01-01T00:00:05.000Z");
const PAUSED = new ExecutionPausedError({ message: "paused" });

const rowOf = (status: ExecutionRecordStatus, claimedAt?: Date): QueuedChildExecution => ({
  tenantId: "acme",
  executionId: "child-1",
  rootExecutionId: "root-1",
  parentExecutionId: "root-1",
  rootWorkflow: "root-workflow",
  workflow: "child-workflow",
  depth: 2,
  status,
  run: "{}",
  queuedAt: new Date(0),
  ...(claimedAt === undefined ? {} : { claimedAt }),
});

const siteOf = (overrides: {
  readonly trees?: { findByIdInTree: ReturnType<typeof vi.fn> } | undefined;
  readonly stoppedAfterStep?: (() => Error | undefined) | undefined;
}) => ({
  tenantId: "acme",
  rootExecutionId: "root-1",
  executionId: "child-1",
  children: {
    ...(overrides.trees === undefined ? {} : { trees: overrides.trees }),
    ...(overrides.stoppedAfterStep === undefined
      ? {}
      : { stoppedAfterStep: overrides.stoppedAfterStep }),
  },
});

describe("#1882: childParkedKeyOf and didChildPark", () => {
  it("formats the parked key with execution id and claimed timestamp", () => {
    expect(childParkedKeyOf("child-1", CLAIMED_AT)).toBe(
      `@agboss/child-parked/child-1/${String(CLAIMED_AT.getTime())}`,
    );
  });

  it("returns true immediately when the watch was aborted, without reading the tree", async () => {
    const findByIdInTree = vi.fn(() => Promise.resolve(undefined));
    const site = siteOf({ trees: { findByIdInTree }, stoppedAfterStep: () => PAUSED });

    expect(await didChildPark(site, rowOf(ExecutionRecordStatus.Queued), true)).toBe(true);
    expect(findByIdInTree).not.toHaveBeenCalled();
  });

  it("returns false without reading the tree when trees, running row, claimedAt, or deferred stop is absent", async () => {
    const findByIdInTree = vi.fn(() => Promise.resolve(true));
    const trees = { findByIdInTree };
    const stopped = vi.fn(() => PAUSED);

    expect(
      await didChildPark(
        siteOf({ trees: undefined, stoppedAfterStep: stopped }),
        rowOf(ExecutionRecordStatus.Running, CLAIMED_AT),
        false,
      ),
    ).toBe(false);
    expect(stopped).not.toHaveBeenCalled();
    expect(await didChildPark(siteOf({ trees, stoppedAfterStep: stopped }), undefined, false)).toBe(
      false,
    );
    expect(
      await didChildPark(
        siteOf({ trees, stoppedAfterStep: stopped }),
        rowOf(ExecutionRecordStatus.Queued),
        false,
      ),
    ).toBe(false);
    expect(
      await didChildPark(
        siteOf({ trees, stoppedAfterStep: stopped }),
        rowOf(ExecutionRecordStatus.Running),
        false,
      ),
    ).toBe(false);
    expect(
      await didChildPark(
        siteOf({ trees, stoppedAfterStep: undefined }),
        rowOf(ExecutionRecordStatus.Running, CLAIMED_AT),
        false,
      ),
    ).toBe(false);
    expect(
      await didChildPark(
        siteOf({ trees, stoppedAfterStep: () => undefined }),
        rowOf(ExecutionRecordStatus.Running, CLAIMED_AT),
        false,
      ),
    ).toBe(false);
    expect(findByIdInTree).not.toHaveBeenCalled();
  });

  it("reads the exact tree and parked key, returning true only when found and false on missing or error", async () => {
    const findByIdInTree = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("store down"));
    const site = siteOf({ trees: { findByIdInTree }, stoppedAfterStep: () => PAUSED });
    const row = rowOf(ExecutionRecordStatus.Running, CLAIMED_AT);

    expect(await didChildPark(site, row, false)).toBe(true);
    expect(await didChildPark(site, row, false)).toBe(false);
    expect(await didChildPark(site, row, false)).toBe(false);
    expect(findByIdInTree).toHaveBeenCalledWith(
      { tenantId: "acme", rootExecutionId: "root-1" },
      childParkedKeyOf("child-1", CLAIMED_AT),
    );
  });
});

describe("#1882: checkStoppedWaiting", () => {
  it.each([
    ["undefined", undefined],
    ["Answered", rowOf(ExecutionRecordStatus.Answered)],
    ["Failed", rowOf(ExecutionRecordStatus.Failed)],
    ["Paused", rowOf(ExecutionRecordStatus.Paused)],
  ])("returns true without throwing when the child already left and row is %s", async (_, row) => {
    const site = siteOf({ stoppedAfterStep: () => PAUSED });
    expect(await checkStoppedWaiting(site, row, true, false)).toBe(true);
    expect(await checkStoppedWaiting(site, row, false, true)).toBe(true);
  });

  it("throws the deferred stop once the child has left and the row is still unsettled", async () => {
    const findByIdInTree = vi.fn(() => Promise.resolve(true));
    const site = siteOf({ trees: { findByIdInTree }, stoppedAfterStep: () => PAUSED });

    await expect(
      checkStoppedWaiting(site, rowOf(ExecutionRecordStatus.Running), true, false),
    ).rejects.toBe(PAUSED);
    expect(findByIdInTree).not.toHaveBeenCalled();

    await expect(
      checkStoppedWaiting(site, rowOf(ExecutionRecordStatus.Queued), false, true),
    ).rejects.toBe(PAUSED);

    await expect(
      checkStoppedWaiting(site, rowOf(ExecutionRecordStatus.Running, CLAIMED_AT), false, false),
    ).rejects.toBe(PAUSED);
  });

  it("returns true without throwing when the child left and there is no deferred stop", async () => {
    const running = rowOf(ExecutionRecordStatus.Running);
    expect(await checkStoppedWaiting(siteOf({}), running, true, false)).toBe(true);
    expect(
      await checkStoppedWaiting(
        siteOf({ stoppedAfterStep: () => undefined }),
        running,
        true,
        false,
      ),
    ).toBe(true);
  });

  it("returns false and does not throw when the child has not left and the row is running", async () => {
    const findByIdInTree = vi.fn(() => Promise.resolve(undefined));
    const site = siteOf({ trees: { findByIdInTree }, stoppedAfterStep: () => PAUSED });

    expect(
      await checkStoppedWaiting(site, rowOf(ExecutionRecordStatus.Running), false, false),
    ).toBe(false);
  });
});

describe("children-settling: settledChildrenOf", () => {
  it("returns an empty list when children is defined without a settled callback", async () => {
    const call = {
      tree: { tenantId: "acme", rootExecutionId: "root-1" },
      signal: new AbortController().signal,
    };
    expect(await settledChildrenOf({}, call)).toEqual([]);
    expect(await settledChildrenOf(undefined, call)).toEqual([]);
  });
});
