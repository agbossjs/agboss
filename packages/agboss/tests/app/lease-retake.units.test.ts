import { describe, expect, it, vi } from "vitest";
import { swapLeaseAboveFence } from "../../src/app/lease-retake.js";

type Swap = Parameters<typeof swapLeaseAboveFence>;

describe("#1852: a pass takes its lease anew above the fence", () => {
  it("a release that fails is a lost lease: told with its cause, and nothing is taken", async () => {
    const down = new Error("the store is down");
    const acquire = vi.fn();
    const onLost = vi.fn();
    const repository = { release: () => Promise.reject(down), acquire } as never;
    const clock = { now: () => new Date(0), monotonicNow: () => 0 } as Swap[3];

    await expect(
      swapLeaseAboveFence(
        repository,
        {} as Swap[1],
        { tenantId: "acme", rootExecutionId: "execution-1" },
        clock,
        {} as Swap[4],
        undefined,
        onLost,
      ),
    ).rejects.toBe(down);

    expect(onLost).toHaveBeenCalledExactlyOnceWith(down);
    expect(acquire).not.toHaveBeenCalled();
  });
});
