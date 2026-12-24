/** #1626 L1: a reassignment that fails once the store has moved the pause is not taken for one that moved nothing. */
import { describe, expect, it, vi } from "vitest";
import { appliedReassignment, type ReassignParts } from "../../src/app/pause-reassignment.js";
import type { ReassignPlan } from "../../src/app/pause-reassign-plan.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { changedNothing } from "../../src/core/made-change.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { asFixture } from "../helpers/as-fixture.js";

const PAUSE = pauseOf("p-1");
const ERROR = () => new PauseError.UnknownPause({ message: "no such pause" });

/** A reassignment in place whose store and whose observer are given. */
const reassigned = (store: () => Promise<unknown>, told: () => Promise<void>) =>
  appliedReassignment(
    asFixture<ReassignParts>({
      clock: { now: () => new Date(0) },
      pauses: { reassignByTenantIdAndPauseId: store },
      deps: {
        config: { name: PAUSE.workflow },
        graph: { nodes: new Map() },
        observer: { onPauseReassigned: told },
      },
    }),
    { pause: PAUSE, plan: asFixture<ReassignPlan>({ change: {}, isInPlace: true, limits: {} }) },
  ).catch((error: unknown) => error);

describe("#1626 L1: a reassignment that fails", () => {
  it("before the store moved the pause: the refusal is one that changed nothing", async () => {
    const error = ERROR();
    const told = vi.fn(() => Promise.resolve());

    expect(await reassigned(() => Promise.reject(error), told)).toBe(error);
    expect(told).not.toHaveBeenCalled();
    expect(changedNothing(error)).toBe(true);
  });

  it("after it, telling who listens: the same class is no longer such a refusal", async () => {
    const error = ERROR();

    expect(
      await reassigned(
        () => Promise.resolve(PAUSE),
        () => Promise.reject(error),
      ),
    ).toBe(error);
    expect(changedNothing(error)).toBe(false);
  });
});
