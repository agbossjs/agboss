/** #1665: the roots that came into the queue for a variant after its abort had released the others. */
import { describe, expect, it, vi } from "vitest";
import { isOfAborted, releasedOfAborted } from "../../src/application/aborted-rows.js";
import type { QueuedOfVariant } from "../../src/infrastructure/root-execution-queue.repository.js";

const RECORDS: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  "e-1": [
    ["bad", "aborted-by-guardrail"],
    ["stopped", "aborted-by-operator"],
    ["good", "active"],
  ],
};

const waiting = (over: Partial<QueuedOfVariant>): QueuedOfVariant => ({
  experimentId: "e-1",
  variantId: "good",
  targetBuildId: "b-2",
  targetProfile: undefined,
  isShadowDryRun: false,
  queued: 1,
  oldestQueuedAt: new Date(0),
  ...over,
});

function rig(rows: readonly QueuedOfVariant[] = []) {
  const find = vi.fn((experimentId: string) => {
    const variants = RECORDS[experimentId]?.map(([variantId, status]) => ({ variantId, status }));
    return Promise.resolve(variants === undefined ? undefined : ({ variants } as never));
  });
  const release = vi.fn((_experimentId: string, _variantId?: string) => Promise.resolve(2));
  const infrastructure = {
    experiments: { find },
    rootQueue: {
      queuedOfVariants: () => Promise.resolve(rows),
      releasePinnedBuildForExperiment: release,
    },
  } as never;
  return { infrastructure, find, release };
}

describe("#1665: the roots of an aborted variant that came after the abort", () => {
  it("are released once per variant, whatever they are pinned to", async () => {
    const { infrastructure, find, release } = rig([
      waiting({ variantId: "bad" }),
      waiting({ variantId: "bad", isShadowDryRun: true }),
      waiting({ variantId: "stopped", targetBuildId: undefined, targetProfile: "economy" }),
      waiting({}),
      waiting({ experimentId: "gone", variantId: "v-1" }),
    ]);

    expect(await releasedOfAborted(infrastructure)).toBe(6);
    expect(release.mock.calls).toEqual([
      ["e-1", "bad"],
      ["e-1", "stopped"],
      ["gone", "v-1"],
    ]);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it("are not looked for among roots that are pinned to nothing: control's", async () => {
    const { infrastructure, find, release } = rig([
      waiting({ variantId: "control", targetBuildId: undefined }),
    ]);

    expect(await releasedOfAborted(infrastructure)).toBe(0);
    expect(find).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it.each([
    ["one pinned to its build", { variantId: "bad", targetBuildId: "b-2" }, true],
    ["one pinned to its profile", { variantId: "stopped", targetProfile: "economy" }, true],
    ["one of a variant that runs", { variantId: "good", targetBuildId: "b-2" }, false],
    ["one of control", { variantId: "control" }, false],
    ["one of no experiment", { experimentId: undefined, targetBuildId: "b-2" }, false],
  ])("are told from others: %s", async (_name, row, expected) => {
    const { infrastructure } = rig();
    const given = { experimentId: "e-1", ...row } as never;
    expect(await isOfAborted(infrastructure, given)).toBe(expected);
  });
});
