/** #1665 (ADR-0048): what a tree is pinned to, where it may be moved, and who may take it — each rule on its own. */
import { describe, expect, it, vi } from "vitest";
import { LentBuild } from "../../src/app/lent-build.js";
import type { OwnBuild } from "../../src/app/own-build.js";
import { isShadowHeld, SHADOW_LEASE_TAKE } from "../../src/app/queued-shadow.js";
import { releasedPins } from "../../src/app/remote/root-pins.js";
import { ASSIGNMENT_KEY, pinSuffixOf } from "../../src/app/tree-assignment.js";
import { ownTreesOnly } from "../../src/application/canary.js";
import { claimsOf } from "../../src/application/instance-claims.js";
import { LEFT_GRACE, LeftTrees } from "../../src/application/left-trees.js";
import { placeOf, type TreePlaceParts } from "../../src/application/tree-places.js";
import type { LeftLook } from "../../src/app/left-tree.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import type { Turn } from "../../src/turns/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };

const own = (ref: object | undefined, ...live: readonly string[]) =>
  asFixture<OwnBuild>({
    ref,
    application: "app",
    aliveSince: () => 7,
    records: {
      liveBuilds: (application: string, since: number) =>
        Promise.resolve(
          application === "app" && since === 7 ? live.map((buildId) => ({ buildId })) : [],
        ),
    },
  });

const placeWith = (pin: object, parts: Pick<TreePlaceParts, "isCanary" | "ownBuild">) =>
  placeOf(
    {
      ...parts,
      infrastructure: asFixture<TreePlaceParts["infrastructure"]>({
        executionTrees: { findByIdInTree: () => Promise.resolve(pin) },
      }),
    },
    TREE,
  );

describe("the place of a tree", () => {
  it("is the primary workers' for a canary when it is pinned to no build", async () => {
    expect(await placeWith({}, { isCanary: true })).toEqual({ kind: "primary" });
    expect(await placeWith({}, { isCanary: false })).toEqual({ kind: "here" });
  });

  it("is the instances of its build, alive while one of its workers is", async () => {
    const pin = { targetBuildId: "b-2" };
    const at = (ownBuild: OwnBuild | undefined) => placeWith(pin, { isCanary: false, ownBuild });
    const gone = { kind: "build", buildId: "b-2", isLive: false };

    expect(await at(own({ buildId: "b-1" }, "b-1", "b-2"))).toEqual({ ...gone, isLive: true });
    expect(await at(own({ buildId: "b-1" }, "b-1"))).toEqual(gone);
    expect(await at(own({ buildId: "b-1" }))).toEqual(gone);
    // an instance that registered no build, and one that has none
    expect(await at(own(undefined, "b-2"))).toEqual({ ...gone, isLive: true });
    expect(await at(undefined)).toEqual(gone);
  });
});

describe("the name of a queued child", () => {
  it("says the build and the profile of its tree, and nothing for a tree of control", () => {
    expect(ASSIGNMENT_KEY).toBe("@agboss/experiment-assignment");
    expect(pinSuffixOf(undefined)).toBe("");
    expect(pinSuffixOf({ experimentId: "e", variantId: "v" })).toBe("");
    expect(pinSuffixOf({ targetBuildId: "b" })).toBe("@build:b");
    expect(pinSuffixOf({ targetProfile: "p" })).toBe("@profile:p");
    expect(pinSuffixOf({ targetBuildId: "b", targetProfile: "p" })).toBe("@build:b@profile:p");
  });
});

describe("the claims of an instance", () => {
  it("name no profile where it has no experiments", () => {
    const claims = claimsOf({ isCanary: true });
    expect(claims).toMatchObject({ isCanary: true, profiles: undefined });
    expect([claims.builtProfiles?.(), claims.withoutProfiles?.()]).toEqual([[], []]);
  });

  it("name the profiles built and refused here", () => {
    const candidates = { profiles: ["built"], unavailable: ["refused"] };
    const claims = claimsOf({
      experiments: { candidates, pinnedProfiles: () => Promise.resolve([]) },
    });
    expect([claims.builtProfiles?.(), claims.withoutProfiles?.()]).toEqual([
      ["built"],
      ["refused"],
    ]);
  });
});

describe("the lease of a shadow", () => {
  it("is taken as a recovery whose loss nobody is told of", async () => {
    expect(SHADOW_LEASE_TAKE.reason).toBe(LeaseTakeoverReason.Recovered);
    const lost = asFixture<{ readonly onLost: () => unknown }>(SHADOW_LEASE_TAKE).onLost();
    expect(lost).toBeInstanceOf(Promise);
    expect(await lost).toBeUndefined();
  });

  it("is probed with that take, and a free one is given back at once", async () => {
    const release = vi.fn(() => Promise.resolve());
    const tryHold = vi.fn(() => Promise.resolve(asFixture<never>({ release })));
    expect(await isShadowHeld({ tryHold }, TREE)).toBe(false);
    expect(tryHold).toHaveBeenCalledExactlyOnceWith(TREE, SHADOW_LEASE_TAKE);
    expect(release).toHaveBeenCalledOnce();
    expect(await isShadowHeld({ tryHold: () => Promise.resolve(undefined) }, TREE)).toBe(true);
  });
});

describe("the build lent to a profile's set", () => {
  it("is the instance's, with no life of its own", async () => {
    const calls: unknown[] = [];
    const host = asFixture<OwnBuild>({
      sources: { deployment: {} },
      ref: { buildId: "b-1" },
      keepSnapshot: () => {
        calls.push("kept");
        return Promise.resolve();
      },
      refreshedRank: (force?: boolean) => {
        calls.push(["rank", force]);
        return Promise.resolve(4);
      },
      stamp: (...call: unknown[]) => {
        calls.push(["stamp", ...call]);
        return Promise.resolve({ isStamped: true });
      },
    });
    const lent = new LentBuild(host);

    expect(lent.ref).toEqual({ buildId: "b-1" });
    const idle = [lent.register(), lent.beat(), lent.retire()];
    for (const one of idle) expect(one).toBeInstanceOf(Promise);
    expect(await Promise.all(idle)).toEqual([[], undefined, undefined]);
    expect(calls).toEqual([]);

    await lent.keepSnapshot();
    expect(await lent.refreshedRank(true)).toBe(4);
    expect(await lent.stamp("acme", "root-1")).toEqual({ isStamped: true });
    expect(calls).toEqual(["kept", ["rank", true], ["stamp", "acme", "root-1"]]);
  });
});

describe("the wait of a tree nobody here may move", () => {
  const rig = () => {
    let now = 0;
    const trees = new LeftTrees({ now: () => new Date(now) });
    return async (at: number, found: LeftLook, tree: object = { runId: "run-1", id: "t-1" }) => {
      now = at;
      const told: boolean[] = [];
      await trees.looked(asFixture<Turn>({ tenantId: "acme", ...tree }), (isDue) => {
        told.push(isDue);
        return Promise.resolve(found);
      });
      return told;
    };
  };

  it("begins again once an instance moved it, however lately it was free", async () => {
    const looked = rig();
    await looked(0, "free");
    await looked(LEFT_GRACE - 10, "free");
    await looked(LEFT_GRACE - 5, "busy");
    expect(await looked(LEFT_GRACE, "free")).toEqual([false]);
  });

  it("begins again when it was last seen the grace ago", async () => {
    const looked = rig();
    await looked(0, "free");
    expect(await looked(LEFT_GRACE, "free")).toEqual([false]);
  });

  it("is its run's, and its turn's when it has no run yet", async () => {
    const looked = rig();
    const first = { runId: null, id: "t-1" };
    await looked(0, "free", first);
    await looked(LEFT_GRACE - 1, "free", first);
    expect(await looked(LEFT_GRACE, "free", { runId: null, id: "t-2" })).toEqual([false]);
    expect(await looked(LEFT_GRACE, "free", { runId: "run-1", id: "t-1" })).toEqual([false]);
    expect(await looked(LEFT_GRACE, "free", first)).toEqual([true]);
  });
});

describe("the trees a canary moves on its own", () => {
  const rig = (ref: object | undefined) => {
    const recover = vi.fn(() => Promise.resolve());
    const executionBuild = vi.fn(() => Promise.resolve(undefined));
    const findByIdInTree = vi.fn(() => Promise.resolve({ targetBuildId: "b-1" }));
    const parts = {
      ownBuild: { ref, records: { executionBuild }, stamp: () => ({ isStamped: true }) },
      infrastructure: { executionTrees: { findByIdInTree } },
    };
    const [kept] = ownTreesOnly([asFixture<never>({ recover })], asFixture<never>(parts));
    const recovered = (runId: string | null) =>
      kept?.recover(asFixture<Turn>({ tenantId: "acme", runId }), new AbortController().signal);
    return { recover, executionBuild, findByIdInTree, recovered };
  };

  it("are asked for by their own tree", async () => {
    const one = rig({ buildId: "b-1" });
    await one.recovered("root-1");
    expect(one.findByIdInTree).toHaveBeenCalledExactlyOnceWith(TREE, ASSIGNMENT_KEY);
    expect(one.recover).toHaveBeenCalledOnce();
  });

  it("are none, and nothing is read, before its build is registered or a root has begun", async () => {
    const unregistered = rig(undefined);
    await unregistered.recovered("root-1");
    const notBegun = rig({ buildId: "b-1" });
    await notBegun.recovered(null);
    for (const one of [unregistered, notBegun]) {
      expect(one.executionBuild).not.toHaveBeenCalled();
      expect(one.recover).not.toHaveBeenCalled();
    }
  });
});

describe("the pins an instance gives back", () => {
  it("are not looked for, and nothing is said, where it can claim nothing", async () => {
    const warn = vi.fn();
    const releaseUnstartablePins = vi.fn(() => Promise.resolve(0));
    const parts = {
      queue: { releaseUnstartablePins },
      clock: { now: () => new Date(0) },
      log: { info: vi.fn(), warn, error: vi.fn() },
    };
    await releasedPins(asFixture<never>(parts));
    await releasedPins(
      asFixture<never>({ ...parts, eligibility: () => Promise.resolve(undefined) }),
    );
    expect(warn).not.toHaveBeenCalled();
    expect(releaseUnstartablePins).not.toHaveBeenCalled();
  });
});
