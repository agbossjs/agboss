/**
 * #1609, F11 — the frame between the take of a lease and the pass that releases it (`lease-guard.ts`): its value leaves the
 * lease held, its failure gives it back before the caller hears, and a release that fails never replaces the first error.
 */
import { describe, expect, it, vi } from "vitest";
import { orReleased, releasedWith } from "../../src/app/lease-guard.js";

const leaseOf = (release: () => Promise<void> = () => Promise.resolve()) => ({
  release: vi.fn(release),
});

describe("#1609: work under a lease just taken", () => {
  it("its value is the caller's, the lease still held", async () => {
    const lease = leaseOf();

    expect(await orReleased(lease, () => Promise.resolve("taken"))).toBe("taken");

    expect(lease.release).not.toHaveBeenCalled();
  });

  it("its failure gives the lease back first, then rejects", async () => {
    const order: string[] = [];
    const lease = leaseOf(async () => {
      await Promise.resolve();
      order.push("released");
    });

    await orReleased(lease, () => Promise.reject(new Error("the read failed"))).catch(
      (error: unknown) => order.push(String(error)),
    );

    expect(order).toEqual(["released", "Error: the read failed"]);
  });

  it("a release that fails too: the first error is the caller's", async () => {
    const lease = leaseOf(() => Promise.reject(new Error("the release failed")));

    await expect(
      orReleased(lease, () => Promise.reject(new Error("the read failed"))),
    ).rejects.toThrow("the read failed");
    await expect(releasedWith(lease, new Error("the plan failed"))).rejects.toThrow(
      "the plan failed",
    );

    expect(lease.release).toHaveBeenCalledTimes(2);
  });
});
