/**
 * #786: the queued roots pinned to a build with no worker — what the gauge says of work that wakes no pool. A live build's are
 * its own workers', a registered build's at zero its own pool's; only an unregistered build's wait for ever.
 */
import { describe, expect, it, vi } from "vitest";
import type { OwnBuild } from "../../src/app/own-build.js";
import { unclaimableRootsOf } from "../../src/application/unclaimable-roots.js";
import type { DemandQuery } from "../../src/infrastructure/wake-demand.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

/** A queue of roots by the build each is pinned to (`none`: unpinned). */
function queueOf(pinned: Readonly<Record<string, number>>) {
  const whole = Object.values(pinned).reduce((sum, count) => sum + count, 0);
  const countDemand = vi.fn(({ buildId, primaryBuildId }: DemandQuery = {}) => {
    if (buildId !== undefined) return Promise.resolve(pinned[buildId] ?? 0);
    if (primaryBuildId === undefined) return Promise.resolve(whole);
    return Promise.resolve((pinned.none ?? 0) + (pinned[primaryBuildId] ?? 0));
  });
  return { countDemand };
}

const clock = new VirtualClock();

/** The instance of `build-own`, with the builds alive and registered beside it. */
function ownOf(live: readonly string[], registered: readonly string[]) {
  const listed = (ids: readonly string[]) =>
    Promise.resolve(["build-own", ...ids].map((buildId) => ({ buildId })));
  const records = {
    liveBuilds: vi.fn(() => listed(live)),
    listBuilds: vi.fn(() => listed(registered)),
  };
  const own = asFixture<OwnBuild>({
    application: "shop",
    records,
    clock,
    deployment: { livenessTtl: seconds(150) },
    sources: { buildId: "build-own" },
  });
  return { own, records };
}

describe("#786: unclaimableRootsOf", () => {
  it("nothing pinned elsewhere: two counts, and no build is asked for", async () => {
    const queue = queueOf({ none: 3, "build-own": 2 });
    const { own, records } = ownOf([], []);

    expect(await unclaimableRootsOf(queue, own)).toEqual({ unregistered: 0, offline: 0 });
    expect(queue.countDemand).toHaveBeenCalledTimes(2);
    expect(records.liveBuilds).not.toHaveBeenCalled();
    expect(records.listBuilds).not.toHaveBeenCalled();
  });

  it("tells a build that never registered from one at zero workers; a live build's roots are neither", async () => {
    const queue = queueOf({ none: 1, "build-own": 1, live: 4, resting: 2, gone: 5, lost: 1 });
    const { own, records } = ownOf(["live"], ["live", "resting"]);

    expect(await unclaimableRootsOf(queue, own)).toEqual({ unregistered: 6, offline: 2 });
    expect(records.liveBuilds).toHaveBeenCalledExactlyOnceWith(
      "shop",
      clock.now().getTime() - seconds(150),
    );
  });

  it("a root taken between two counts is never a negative rest", async () => {
    const queue = queueOf({ resting: 1 });
    queue.countDemand.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    queue.countDemand.mockResolvedValueOnce(3);
    const { own } = ownOf([], ["resting"]);

    expect(await unclaimableRootsOf(queue, own)).toEqual({ unregistered: 0, offline: 3 });
  });

  it("a store that cannot count says nothing", async () => {
    expect(await unclaimableRootsOf({}, ownOf([], []).own)).toBeUndefined();
  });
});
