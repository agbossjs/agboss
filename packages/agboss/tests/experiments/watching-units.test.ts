/** #1665: what an instance says is watched of the experiments, and the look it takes its turn with. */
import { describe, expect, it, vi } from "vitest";
import { watchingOf } from "../../src/application/experiment-watching.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { asFixture } from "../helpers/as-fixture.js";
import { slotsOf } from "./simulated-cluster.js";

const HOUR = 3_600_000;

function rig(reflection?: object) {
  const clock = new VirtualClock();
  const rateLimits = slotsOf("a", clock, new InMemoryDatabase());
  const release = vi.spyOn(rateLimits, "release");
  const list = vi.fn(() => Promise.resolve([]));
  const onExperimentLook = vi.fn();
  const infrastructure = { rateLimits, clock, experiments: { list }, rootQueue: {} };
  const host = {
    assembled: { reflection, workflows: [], application: Object },
    options: { canary: false },
    base: {
      pii: { infrastructure, log: { warn: vi.fn() } },
      own: {},
      observed: { onExperimentLook },
    },
  };
  const watching = watchingOf(asFixture<never>(host), () => clock.now());
  return { watching, release, list, onExperimentLook, rateLimits };
}

describe("what is watched of the experiments", () => {
  const recorded = { bucketWidthMs: HOUR, stalledPauseAfterMs: HOUR };

  it("is nothing while no instance looks", async () => {
    expect(await rig(recorded).watching.monitored()).toEqual({
      ...{ monitor: false, runs: false, bucketWidthMs: HOUR },
    });
  });

  it("is everything once this one took its turn, but the runs of an application that records none", async () => {
    const one = rig(recorded);
    one.watching.begun(asFixture<never>({}));
    expect(await one.watching.monitored()).toEqual({
      ...{ monitor: true, runs: true, bucketWidthMs: HOUR },
    });
    const unrecorded = rig();
    unrecorded.watching.begun(asFixture<never>({}));
    expect(await unrecorded.watching.monitored()).toEqual({
      ...{ monitor: true, runs: false, bucketWidthMs: undefined },
    });
  });
});

describe("the look of an instance", () => {
  it("stops with nothing to give back before its first tick", async () => {
    const { watching, release } = rig();
    const look = watching.begun(asFixture<never>({}));
    expect(look.name).toBe("experiments");
    await expect(look.settled?.()).resolves.toBeUndefined();
    expect(release).not.toHaveBeenCalled();
  });

  it("waits for the look that runs when it stops, and gives its slot back", async () => {
    const { watching, release, list, onExperimentLook } = rig();
    const look = watching.begun(asFixture<never>({}));
    await look.run();
    await look.settled?.();
    expect(list).toHaveBeenCalledOnce();
    expect(onExperimentLook.mock.calls).toEqual([["done"]]);
    expect(release).toHaveBeenCalledOnce();
  });
});
