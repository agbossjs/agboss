/**
 * Direct unit tests for `after-undo-look.ts` (#1852 M3): copying namespaces and children,
 * marking entries undone, rethrowing hold errors immediately, retrying transient errors up to
 * `LATE_WRITE_MAX_RETRIES`, pausing with `setImmediate` only after attempt 1, and logging/holding
 * with `CheckpointUnreadable` on non-transient or exhausted errors.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { refreshedEntries } from "../../../src/app/compensation/after-undo-look.js";
import type { AppDeps } from "../../../src/app/app-deps.js";
import type { TreeState } from "../../../src/app/tree-move-types.js";
import type { ChildIdentityRecord } from "../../../src/flow/runtime/child-records.js";
import { HeldStepError } from "../../../src/flow/runtime/hold-errors.js";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";
import { LATE_WRITE_MAX_RETRIES } from "../../../src/run/late-write-flush.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { entryOf } from "../../flow/runtime/fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({
  withUndoneMarks: vi.fn((_marks: unknown, entries: readonly unknown[]) =>
    Promise.resolve(entries),
  ),
  withoutFinish: vi.fn((_deps: unknown, _tree: unknown, entries: readonly unknown[]) =>
    Promise.resolve(entries),
  ),
}));

vi.mock("../../../src/flow/runtime/compensation/unwinding-marks.js", () => ({
  withUndoneMarks: mocks.withUndoneMarks,
}));
vi.mock("../../../src/app/compensation/finish-reversed.js", () => ({
  withoutFinish: mocks.withoutFinish,
}));

const STATE: TreeState = {
  runId: "root-1",
  threadId: "thread-1",
  tenantId: "acme",
  startedVersion: "1.0.0",
};
const MARKS = {
  trees: undefined,
  tree: { tenantId: "acme", rootExecutionId: "root-1" },
  key: "@agboss/unwinding",
};

function makeDeps() {
  const error = vi.fn();
  const deps = asFixture<AppDeps>({ log: { info: vi.fn(), warn: vi.fn(), error } });
  return { deps, error };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("refreshedEntries (after-undo-look.ts)", () => {
  it("copies namespaces and children into the caller maps and filters entries", async () => {
    const { deps, error } = makeDeps();
    const namespaces = new Map<string, string>();
    const children = new Map<string, ChildIdentityRecord>();
    const child: ChildIdentityRecord = {
      executionId: "child-1",
      rootExecutionId: "root-1",
      parentExecutionId: "root-1",
      inheritedUsage: 0,
    };
    const entry = entryOf("fresh");
    const filtered = [entryOf("after-finish")];
    const marked = [entryOf("after-marks")];
    mocks.withoutFinish.mockResolvedValueOnce(filtered);
    mocks.withUndoneMarks.mockResolvedValueOnce(marked);

    const result = await refreshedEntries(
      deps,
      STATE,
      MARKS,
      () =>
        Promise.resolve({
          entries: [entry],
          namespaces: new Map([["child-1", "booking:1"]]),
          children: new Map([["child-1", child]]),
        }),
      namespaces,
      children,
    );

    expect(result).toBe(marked);
    expect(namespaces.get("child-1")).toBe("booking:1");
    expect(children.get("child-1")).toBe(child);
    expect(mocks.withoutFinish).toHaveBeenCalledExactlyOnceWith(deps, MARKS.tree, [entry]);
    expect(mocks.withUndoneMarks).toHaveBeenCalledExactlyOnceWith(MARKS, filtered);
    expect(error).not.toHaveBeenCalled();
  });

  it("rethrows a hold error immediately without retrying or logging", async () => {
    const { deps, error } = makeDeps();
    const hold = new HeldStepError(HoldReason.CheckpointUnreadable, "already held");
    const readCheckpoint = vi.fn(() => Promise.reject(hold));

    await expect(
      refreshedEntries(deps, STATE, MARKS, readCheckpoint, new Map(), new Map()),
    ).rejects.toBe(hold);

    expect(readCheckpoint).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it("logs and holds without retrying on a non-transient error", async () => {
    const { deps, error } = makeDeps();
    const readCheckpoint = vi.fn(() => Promise.reject(new TypeError("bad checkpoint")));

    await expect(
      refreshedEntries(deps, STATE, MARKS, readCheckpoint, new Map(), new Map()),
    ).rejects.toMatchObject({
      name: "HeldStepError",
      reason: HoldReason.CheckpointUnreadable,
      message:
        "last look after undo of execution root-1 could not read checkpoint: keeping tree held",
    });

    expect(readCheckpoint).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      "execution.after-undo-look-failed",
      "last look after undo of execution root-1 could not read checkpoint (TypeError): keeping tree held",
      { executionId: "root-1", tenantId: "acme" },
    );
  });

  it("retries a transient error after yielding once via setImmediate on attempt 1", async () => {
    const { deps, error } = makeDeps();
    const entry = entryOf("recovered");
    const readCheckpoint = vi
      .fn()
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce({ entries: [entry], namespaces: new Map(), children: new Map() });
    const immediateSpy = vi.spyOn(globalThis, "setImmediate");

    const result = await refreshedEntries(deps, STATE, MARKS, readCheckpoint, new Map(), new Map());

    expect(readCheckpoint).toHaveBeenCalledTimes(2);
    expect(immediateSpy).toHaveBeenCalledTimes(1);
    expect(result).toStrictEqual([entry]);
    expect(error).not.toHaveBeenCalled();
    immediateSpy.mockRestore();
  });

  it("tries LATE_WRITE_MAX_RETRIES + 1 times on persistent transient errors, yields only after attempt 1, then holds", async () => {
    const { deps, error } = makeDeps();
    const readCheckpoint = vi.fn(() => Promise.reject(new Error("still busy")));
    const immediateSpy = vi.spyOn(globalThis, "setImmediate");

    await expect(
      refreshedEntries(deps, STATE, MARKS, readCheckpoint, new Map(), new Map()),
    ).rejects.toMatchObject({
      name: "HeldStepError",
      reason: HoldReason.CheckpointUnreadable,
      message:
        "last look after undo of execution root-1 could not read checkpoint: keeping tree held",
    });

    expect(readCheckpoint).toHaveBeenCalledTimes(LATE_WRITE_MAX_RETRIES + 1);
    expect(immediateSpy).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      "execution.after-undo-look-failed",
      "last look after undo of execution root-1 could not read checkpoint (Error): keeping tree held",
      { executionId: "root-1", tenantId: "acme" },
    );
    immediateSpy.mockRestore();
  });
});
