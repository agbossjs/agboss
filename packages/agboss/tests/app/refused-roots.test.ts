import { describe, expect, it, vi } from "vitest";
import { RefusedRoots, type RefusedParts } from "../../src/app/remote/refused-roots.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { minutes } from "../../src/units/index.js";

/** #1609: what an instance keeps of the queued roots it cannot run: what its claims skip, for how long, and when it is forgotten. */

function rig(over: Partial<RefusedParts> = {}) {
  const clock = new VirtualClock();
  const rows = new Map<string, QueuedRootExecution>();
  const find = vi.fn((_tenantId: string, id: string) => Promise.resolve(rows.get(id)));
  const onLeft = vi.fn(() => Promise.resolve());
  const warn = vi.fn();
  const refused = new RefusedRoots(
    {
      queue: { findByTenantIdAndExecutionId: find },
      clock,
      log: { info: vi.fn(), warn, error: vi.fn() },
      onLeft,
      ...over,
    },
    new AbortController().signal,
    vi.fn(),
  );
  const refuse = (id: string): QueuedRootExecution => {
    const row = queuedRoot(id, { queuedAt: clock.now() });
    rows.set(id, row);
    refused.refuse(row, "no");
    return row;
  };
  const skipped = (): string[] => refused.current().map((root) => root.executionId);
  return { clock, rows, find, onLeft, warn, refused, refuse, skipped };
}

describe("#1609: the roots an instance refused", () => {
  it("a root that still waits is skipped on, and its refusal is told to the wake demand again", async () => {
    const { refused, refuse, skipped, onLeft, warn } = rig();
    const row = refuse("r-1");

    await refused.review();
    await refused.review();

    expect(skipped()).toEqual(["r-1"]);
    expect(onLeft.mock.calls).toEqual([
      [row, WakeRefusalReason.Blocked],
      [row, WakeRefusalReason.Blocked],
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a root another instance runs is kept, for it may come back, and no refusal is told", async () => {
    const { refused, refuse, rows, skipped, onLeft } = rig();
    rows.set("r-1", { ...refuse("r-1"), status: ExecutionRecordStatus.Running });

    await refused.review();

    expect(skipped()).toEqual(["r-1"]);
    expect(onLeft).not.toHaveBeenCalled();
  });

  it.each([
    ["is gone", undefined],
    ["has ended", { status: ExecutionRecordStatus.Answered }],
    ["is erased", { erased: true }],
    ["was queued anew under its id", { queuedAt: new Date(0) }],
  ] as const)("a root that %s is forgotten", async (_name, change) => {
    const { refused, refuse, rows, skipped } = rig();
    const row = refuse("r-1");
    if (change === undefined) rows.delete("r-1");
    else rows.set("r-1", { ...row, ...change });

    await refused.review();

    expect(skipped()).toEqual([]);
    expect(refused.since).toEqual([]);
  });

  it("one look reads a hundred, the next goes on with the others", async () => {
    const { refused, refuse, find } = rig();
    for (let index = 0; index < 150; index += 1) refuse(`r-${String(index)}`);

    await refused.review();
    expect(find).toHaveBeenCalledTimes(100);
    await refused.review();

    expect(find.mock.calls[100]?.[1]).toBe("r-100");
    expect(new Set(find.mock.calls.map(([, id]) => id)).size).toBe(150);
  });

  it("a store that fails is told and forgets nothing; the next look begins with another root", async () => {
    const { refused, refuse, find, skipped, warn } = rig();
    refuse("r-1");
    refuse("r-2");
    find.mockRejectedValueOnce(new Error("down"));

    await refused.review();

    expect(warn).toHaveBeenLastCalledWith(
      "root-queue.failed",
      "the refused roots could not be looked at: Error: down",
      {},
    );
    expect(skipped().sort()).toEqual(["r-1", "r-2"]);
    await refused.review();
    expect(find.mock.calls[1]?.[1]).toBe("r-2");
  });

  it("a root is claimed once more when it has waited as long as an unknown codec may (#1689), then never again", async () => {
    const { clock, refused, refuse, skipped, warn } = rig({ codec: { unknownWait: minutes(10) } });
    const row = refuse("r-1");
    await clock.advance(minutes(9));
    expect(skipped()).toEqual(["r-1"]);
    await clock.advance(minutes(1));
    expect(skipped()).toEqual([]);

    refused.refuse(row, "no");
    await clock.advance(minutes(1000));

    expect(skipped()).toEqual(["r-1"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
