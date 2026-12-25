import { describe, expect, it, vi } from "vitest";
import { PIN_GRACE, releasedPins } from "../../src/app/remote/root-pins.js";

const MINE = { selfBuildId: "b-1", buildSequence: 1, entries: [] };

function rig(released: () => Promise<number>, eligibility: object = MINE) {
  const warn = vi.fn((_code: string, _text: string) => undefined);
  const releaseUnstartablePins = vi.fn((_mine: object, _before: Date) => released());
  const parts = {
    queue: { releaseUnstartablePins },
    clock: { now: () => new Date(PIN_GRACE + 5) },
    log: { info: vi.fn(), warn, error: vi.fn() },
    eligibility: () => Promise.resolve(eligibility as typeof MINE),
  };
  return { parts, warn, releaseUnstartablePins };
}

describe("#1665 (M5): the roots pinned to this build that it cannot start", () => {
  it("are given back once they waited for the grace, and said so", async () => {
    const { parts, warn, releaseUnstartablePins } = rig(() => Promise.resolve(3));
    await releasedPins(parts);
    expect(releaseUnstartablePins).toHaveBeenCalledExactlyOnceWith(MINE, new Date(5));
    expect(warn.mock.calls).toEqual([
      [
        "experiment.pins-released",
        "3 queued roots pinned to build b-1 cannot be started by it: they run on control",
        {},
      ],
    ]);
  });

  it("are not looked for by an instance with no build, and nothing is said when there is none", async () => {
    const none = rig(() => Promise.resolve(0));
    await releasedPins(none.parts);
    expect(none.warn).not.toHaveBeenCalled();
    const unregistered = rig(() => Promise.resolve(1), { buildSequence: 0, entries: [] });
    await releasedPins(unregistered.parts);
    await releasedPins({ ...unregistered.parts, eligibility: undefined });
    expect(unregistered.releaseUnstartablePins).not.toHaveBeenCalled();
  });

  it("wait for the next sweep when the queue cannot be read", async () => {
    const { parts, warn } = rig(() => Promise.reject(new Error("down")));
    await releasedPins(parts);
    expect(warn.mock.calls[0]?.slice(0, 2)).toEqual([
      "root-queue.failed",
      "the pinned roots were not looked at: Error: down",
    ]);
  });

  it("and those of an aborted variant are given back by any worker, one with no build too", async () => {
    const { parts, warn } = rig(() => Promise.resolve(0), { buildSequence: 0, entries: [] });
    await releasedPins({ ...parts, releaseAborted: () => Promise.resolve(2) });
    await releasedPins({ ...parts, releaseAborted: () => Promise.resolve(0) });
    expect(warn.mock.calls).toEqual([
      [
        "experiment.pins-released",
        "2 roots were queued for a variant that had been aborted: they run on control",
        {},
      ],
    ]);
  });
});
