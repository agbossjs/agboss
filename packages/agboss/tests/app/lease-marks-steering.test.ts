/**
 * #1529: `steeringOf` — where a tree's agents read an operator's directive: the instance's lease store, history
 * and clock as they are, and the seal's keys only when the application seals (`Infrastructure.steerSeal`).
 */
import { describe, expect, it } from "vitest";
import { steeringOf } from "../../src/app/lease-marks.js";

const parts = {
  executionLeases: { name: "leases" },
  executionHistory: { name: "history" },
  clock: { now: () => new Date(0) },
  logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
};

describe("#1529: steeringOf", () => {
  it("hands the stores and the clock on as they are; no seal key when the application seals nothing", () => {
    const seam = steeringOf(parts as never);

    expect(seam.leases).toBe(parts.executionLeases);
    expect(seam.history).toBe(parts.executionHistory);
    expect(seam.clock).toBe(parts.clock);
    expect(Object.keys(seam)).not.toContain("seal");
    expect(Object.keys(seam)).not.toContain("codec");
  });

  it("carries the application's payload codec as it is when it has one (#1689: the queue's unread-codec wait and the enqueue read it there)", () => {
    const payloadCodec = { unknownWait: 5_000 };

    const seam = steeringOf({ ...parts, payloadCodec } as never);

    expect(seam.codec).toBe(payloadCodec);
    expect(Object.keys(seam)).not.toContain("seal");
  });

  it("carries the application's seal keys when it seals", () => {
    const steerSeal = { key: "k", previousKey: "old" };

    expect(steeringOf({ ...parts, steerSeal } as never).seal).toBe(steerSeal);
  });
});
