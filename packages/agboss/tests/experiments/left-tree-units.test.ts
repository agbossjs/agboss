/** #1665 (ADR-0048): a look at a tree nobody here may move holds it when it is due, naming what is gone, and lets its lease go. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentOutputOf } from "../../src/app/current-output.js";
import { heldAtPlan, raisedHold, restingOutputOf } from "../../src/app/framework-hold.js";
import { leftOutputOf, lookAtLeftOf } from "../../src/app/left-tree.js";
import { VariantUnavailableError } from "../../src/flow/runtime/hold-errors.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { NotPausedError } from "../../src/run/resume-agent.js";
import type { Turn } from "../../src/turns/index.js";
import { asFixture } from "../helpers/as-fixture.js";

vi.mock("../../src/app/framework-hold.js", () => ({
  heldAtPlan: vi.fn(() => Promise.resolve()),
  raisedHold: vi.fn(() => Promise.resolve()),
  restingOutputOf: vi.fn(() => Promise.resolve("its last checkpoint")),
}));
vi.mock("../../src/app/current-output.js", () => ({ currentOutputOf: vi.fn() }));

afterEach(() => {
  vi.clearAllMocks();
});

const RECORD = { runId: "root-1", threadId: "thread-1", tenantId: "acme", status: "running" };
const STATE = { runId: "root-1", threadId: "thread-1", tenantId: "acme", startedVersion: "2.0.0" };

function rig(isFree = true) {
  const warn = vi.fn();
  const release = vi.fn(() => Promise.resolve());
  const lease = { release };
  const tryHold = vi.fn(() => Promise.resolve(isFree ? lease : undefined));
  const parts = { deps: { config: { version: "2.0.0" }, log: { warn } }, leases: { tryHold } };
  const look = lookAtLeftOf(asFixture<never>(parts));
  const looked = (more: object, isDue: boolean) =>
    look(asFixture<Turn>({ ...RECORD, ...more }), "the build b-9", isDue);
  return { warn, release, lease, tryHold, parts, looked };
}

describe("a look at a left tree", () => {
  it("finds one with no run yet, or whose lease another holds, busy", async () => {
    const none = rig();
    expect(await none.looked({ runId: null }, true)).toBe("busy");
    expect(none.tryHold).not.toHaveBeenCalled();
    expect(await rig(false).looked({}, true)).toBe("busy");
    expect(heldAtPlan).not.toHaveBeenCalled();
  });

  it("changes nothing before it is due", async () => {
    const { looked, warn, release, tryHold } = rig();
    expect(await looked({}, false)).toBe("free");
    expect(warn).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(tryHold.mock.calls).toEqual([
      [{ tenantId: "acme", rootExecutionId: "root-1" }, expect.anything()],
    ]);
  });

  it("holds a running one at its plan, on the version it began with, and says what is gone", async () => {
    const { looked, warn, release, parts, lease } = rig();
    expect(await looked({ configVersion: "1.0.0" }, true)).toBe("held");
    const state = { ...STATE, startedVersion: "1.0.0" };
    const gone = new VariantUnavailableError("the build b-9");
    expect(heldAtPlan).toHaveBeenCalledExactlyOnceWith(parts, state, lease, gone);
    expect(raisedHold).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      [
        "experiment.variant-gone",
        "execution root-1 is pinned to the build b-9, which no instance runs any more",
        { executionId: "root-1", tenantId: "acme" },
      ],
    ]);
    expect(release).toHaveBeenCalledOnce();
  });

  it("raises the hold of a paused one, on the version of now when its record names none", async () => {
    const { looked, parts, release } = rig();
    expect(await looked({ status: "paused", configVersion: undefined }, true)).toBe("held");
    expect(raisedHold).toHaveBeenCalledExactlyOnceWith(parts, STATE, HoldReason.VariantUnavailable);
    expect(heldAtPlan).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
});

describe("where a left tree is", () => {
  const parts = asFixture<Parameters<typeof leftOutputOf>[0]>({ deps: "deps", paused: "paused" });
  const where = () => leftOutputOf(parts, STATE);

  it("is its rest, or its last checkpoint while its own instance moves it", async () => {
    vi.mocked(currentOutputOf).mockResolvedValueOnce(asFixture<never>({ status: "paused" }));
    expect(await where()).toEqual({ status: "paused" });
    expect(currentOutputOf).toHaveBeenCalledExactlyOnceWith("deps", "paused", STATE);

    vi.mocked(currentOutputOf).mockRejectedValueOnce(
      asFixture(Object.create(NotPausedError.prototype) as object),
    );
    expect(await where()).toBe("its last checkpoint");
    expect(restingOutputOf).toHaveBeenCalledExactlyOnceWith("deps", STATE);
  });

  it("is not guessed when it cannot be read", async () => {
    vi.mocked(currentOutputOf).mockRejectedValueOnce(new Error("the store is down"));
    await expect(where()).rejects.toThrow("the store is down");
    expect(restingOutputOf).not.toHaveBeenCalled();
  });
});
