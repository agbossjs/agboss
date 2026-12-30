/** #1665 (ADR-0048): a variant's tree is moved on its profile's set or by its build alone, and a row that cannot run here waits. */
import { describe, expect, it, vi } from "vitest";
import type { BuiltApp } from "../../src/app/create-app.js";
import type { ChildRegistry } from "../../src/app/remote/child-registry.js";
import type { ResumeCalls } from "../../src/app/root-routing.js";
import { ASSIGNMENT_KEY } from "../../src/app/tree-assignment.js";
import type { BuiltApplication } from "../../src/application/create-app.js";
import { treeProfilesOf, type TreeProfileParts } from "../../src/application/variant-routing.js";
import { CandidateUnavailableError } from "../../src/experiments/candidate-sets.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const PAUSE = { tenantId: "acme", pauseId: "pause-1" };

const workflow = (name: string, on: string) =>
  asFixture<BuiltApp>({
    app: { on },
    deps: { config: { name }, graph: { nodes: new Map() } },
    runQueued: () => Promise.resolve({ kind: "ran", on }),
  });

const OWN = workflow("orders", "own");
const SET = asFixture<BuiltApplication>({
  workflows: [workflow("others", "set-others"), workflow("orders", "set")],
});

interface Rig {
  readonly pin?: object | undefined;
  readonly parts?: object;
  /** What `sets.use` fails with. */
  readonly fails?: Error;
  readonly pause?: object | undefined;
  readonly unavailable?: readonly string[];
  readonly variants?: readonly object[];
  readonly released?: number;
}

function rig({ pin, parts, fails, pause = TREE, unavailable = [], ...queue }: Rig = {}) {
  const warn = vi.fn();
  const use = vi.fn((_profile: string, work: (set: BuiltApplication) => Promise<unknown>) =>
    fails === undefined ? work(SET) : Promise.reject(fails),
  );
  const shadow = vi.fn(() => Promise.resolve({ kind: "shadowed" }));
  const saveIfAbsentInTree = vi.fn(() => Promise.resolve(true));
  const release = vi.fn(() => Promise.resolve(queue.released ?? 0));
  const findByIdInTree = vi.fn(() => Promise.resolve(pin));
  const trees = treeProfilesOf(
    asFixture<TreeProfileParts>({
      infrastructure: {
        executionTrees: { findByIdInTree, saveIfAbsentInTree },
        rootQueue: {
          findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
          releasePinnedBuildForExperiment: release,
        },
        pausedExecutions: {
          findByTenantIdAndPauseId: () => Promise.resolve(pause === TREE ? TREE : undefined),
        },
        experiments: { find: () => Promise.resolve({ variants: queue.variants ?? [] }) },
      },
      sets: { use, unavailable },
      log: { warn },
      shadow,
      isCanary: false,
      ...parts,
    }),
  );
  return { trees, warn, use, shadow, saveIfAbsentInTree, release, findByIdInTree };
}

const onOf = (one: BuiltApp) => Promise.resolve(asFixture<{ on: string }>(one.app).on);
const GONE = new CandidateUnavailableError("no such model");
const ownBuildOf = (...live: readonly object[]) => ({
  ref: { buildId: "b-1" },
  application: "app",
  aliveSince: () => 0,
  records: { liveBuilds: () => Promise.resolve(live) },
});

describe("work on a tree", () => {
  it("is done here for a tree of control, and for one that has not begun with nothing read", async () => {
    const none = rig({ pin: { targetBuildId: "b-9" } });
    const notBegun = { tenantId: "acme", rootExecutionId: null };
    expect(await none.trees.onTree(notBegun, OWN, onOf)).toEqual({ done: "own" });
    expect(none.findByIdInTree).not.toHaveBeenCalled();
    const control = rig();
    expect(await control.trees.onTree(TREE, OWN, onOf)).toEqual({ done: "own" });
    expect(control.use).not.toHaveBeenCalled();
    expect(control.findByIdInTree).toHaveBeenCalledExactlyOnceWith(TREE, ASSIGNMENT_KEY);
  });

  it("is done on the workflow of the same name of the profile's set", async () => {
    const { trees, use } = rig({ pin: { targetProfile: "fast" } });
    expect(await trees.onTree(TREE, OWN, onOf)).toEqual({ done: "set" });
    expect(use.mock.calls[0]?.[0]).toBe("fast");
    const other = workflow("unknown", "own");
    expect(await trees.onTree(TREE, other, onOf)).toMatchObject({
      left: { what: 'the profile "fast"' },
    });
  });

  it("is left to the build, the primary workers or an instance of the profile", async () => {
    const build = rig({ pin: { targetBuildId: "b-9" } });
    expect(await build.trees.onTree(TREE, OWN, onOf)).toEqual({
      left: { what: "the build b-9", isLive: false },
    });
    const canary = rig({ parts: { isCanary: true } });
    expect(await canary.trees.onTree(TREE, OWN, onOf)).toEqual({
      left: { what: "a primary build", isLive: true },
    });
    const none = { ownBuild: ownBuildOf() };
    const profile = rig({ pin: { targetProfile: "fast" }, fails: GONE, parts: none });
    expect(await profile.trees.onTree(TREE, OWN, onOf)).toEqual({
      left: { what: 'the profile "fast"', isLive: false },
    });
  });

  it("fails with what the work failed with", async () => {
    const failed = rig({ pin: { targetProfile: "fast" }, fails: new Error("the store is down") });
    await expect(failed.trees.onTree(TREE, OWN, onOf)).rejects.toThrow("the store is down");
  });
});

describe("whose tree it is", () => {
  it("is moved here with a pin to nothing alone, and gone on with on a set that is run here", async () => {
    const control = rig().trees;
    expect([await control.movesHere(TREE), await control.canMove(TREE)]).toEqual([true, true]);
    const profile = { targetProfile: "fast" };
    const here = rig({ pin: profile }).trees;
    expect([await here.movesHere(TREE), await here.canMove(TREE)]).toEqual([false, true]);
    const gone = rig({ pin: profile, fails: GONE }).trees;
    expect([await gone.movesHere(TREE), await gone.canMove(TREE)]).toEqual([false, false]);
    const build = rig({ pin: { targetBuildId: "b-9" } }).trees;
    expect([await build.movesHere(TREE), await build.canMove(TREE)]).toEqual([false, false]);
  });

  it("is the build's of the canary it began on, when that one has a build", async () => {
    const canary = rig({ parts: { isCanary: true, ownBuild: ownBuildOf() } });
    await canary.trees.begun(TREE);
    expect(canary.saveIfAbsentInTree).toHaveBeenCalledExactlyOnceWith(TREE, ASSIGNMENT_KEY, {
      targetBuildId: "b-1",
    });
    const others = [{ isCanary: true }, { isCanary: true, ownBuild: {} }, {}];
    for (const parts of others) {
      const one = rig({ parts });
      await one.trees.begun(TREE);
      expect(one.saveIfAbsentInTree).not.toHaveBeenCalled();
    }
  });
});

describe("an answer to a pause", () => {
  const own = asFixture<ResumeCalls>({ on: "own" });
  const on = (calls: ResumeCalls) => Promise.resolve(asFixture<{ on: string }>(calls).on);

  it("is taken on the profile's set of its tree, else recorded by the instance's own calls", async () => {
    const pin = { targetProfile: "fast" };
    expect(await rig({ pin }).trees.onPauseOf(PAUSE, "orders", own, on)).toBe("set");
    expect(await rig({ pin, fails: GONE }).trees.onPauseOf(PAUSE, "orders", own, on)).toBe("own");
    expect(await rig().trees.onPauseOf(PAUSE, "orders", own, on)).toBe("own");
    const unknown = rig({ pin, pause: {} });
    expect(await unknown.trees.onPauseOf(PAUSE, "orders", own, on)).toBe("own");
    expect(unknown.findByIdInTree).not.toHaveBeenCalled();
  });
});

describe("a queued child", () => {
  const own = asFixture<ChildRegistry>({ on: "own" });
  const same = (registry: ChildRegistry) => Promise.resolve(registry);

  it("runs with the instance's registry for a tree of control and one that has not begun", async () => {
    expect(await rig().trees.onTreeRegistry(TREE, own, same)).toBe(own);
    const { trees, findByIdInTree } = rig({ pin: { targetBuildId: "b-9" } });
    const notBegun = { tenantId: "acme", rootExecutionId: null };
    expect(await trees.onTreeRegistry(notBegun, own, same)).toBe(own);
    expect(findByIdInTree).not.toHaveBeenCalled();
  });

  it("runs with one registry of its profile's set, made once", async () => {
    const { trees } = rig({ pin: { targetProfile: "fast" } });
    const first = await trees.onTreeRegistry(TREE, own, same);
    expect(first).toHaveProperty("rootOf");
    expect(await trees.onTreeRegistry(TREE, own, same)).toBe(first);
  });

  it("is left when its tree is not moved here", async () => {
    const build = rig({ pin: { targetBuildId: "b-9" } });
    expect(await build.trees.onTreeRegistry(TREE, own, same)).toBe("left");
    expect(build.use).not.toHaveBeenCalled();
    const gone = rig({ pin: { targetProfile: "fast" }, fails: GONE });
    expect(await gone.trees.onTreeRegistry(TREE, own, same)).toBe("left");
  });
});

describe("a claimed row", () => {
  const row = (more: object = {}) =>
    asFixture<QueuedRootExecution>({ tenantId: "acme", executionId: "root-1", ...more });

  it("runs on the instance's own workflow, or on its profile's set", async () => {
    expect(await rig().trees.run(row(), OWN)).toEqual({ kind: "ran", on: "own" });
    const { trees } = rig();
    expect(await trees.run(row({ targetProfile: "fast" }), OWN)).toEqual({
      kind: "ran",
      on: "set",
    });
  });

  it("of a shadow is run as one, on its profile's set when it names one", async () => {
    const { trees, shadow, use } = rig();
    expect(await trees.run(row({ isShadowDryRun: true }), OWN)).toEqual({ kind: "shadowed" });
    expect(use).not.toHaveBeenCalled();
    const profiled = row({ isShadowDryRun: true, targetProfile: "fast" });
    expect(await trees.run(profiled, OWN)).toEqual({ kind: "shadowed" });
    expect(use).toHaveBeenCalledOnce();
    expect(shadow).toHaveBeenLastCalledWith(profiled, OWN);
  });

  it("waits while its set cannot be built, and says why", async () => {
    const profiled = row({ targetProfile: "fast" });
    const ownBuild = ownBuildOf();
    const cases = [
      [{}, ["fast"], "locked"],
      [{ ownBuild }, [], "locked"],
      [{ ownBuild }, ["fast"], "left"],
    ] as const;
    for (const [parts, unavailable, kind] of cases) {
      const { trees, warn } = rig({ fails: GONE, parts, unavailable });
      expect(await trees.run(profiled, OWN)).toEqual({ kind });
      expect(warn.mock.calls).toEqual([
        [
          "experiment.profile-set",
          "root root-1 waits: no such model",
          { executionId: "root-1", tenantId: "acme" },
        ],
      ]);
    }
  });

  it("waits as well when its workflow is none of the profile's", async () => {
    const { trees, warn } = rig();
    const end = await trees.run(row({ targetProfile: "fast" }), workflow("unknown", "own"));
    expect(end).toEqual({ kind: "locked" });
    expect(warn.mock.calls.map((call) => call[1] as unknown)).toEqual([
      "root root-1 waits: unknown is no workflow of the profile",
    ]);
  });

  it("fails with what its run failed with, and says nothing of the set", async () => {
    const { trees, warn } = rig({ fails: new Error("the store is down") });
    await expect(trees.run(row({ targetProfile: "fast" }), OWN)).rejects.toThrow(
      "the store is down",
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("of an aborted variant is put back and released, so that it runs on control", async () => {
    const variants = [{ variantId: "v", status: "aborted-by-operator" }];
    const aborted = row({ experimentId: "e", variantId: "v", targetProfile: "fast" });
    for (const released of [1, 0]) {
      const { trees, release, use } = rig({ variants, released });
      const end = await trees.run(aborted, OWN);
      expect(end).toEqual({ kind: "locked", onQueued: expect.any(Function) as unknown });
      expect(use).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(await asFixture<{ onQueued: () => unknown }>(end).onQueued()).toBe(released === 1);
      expect(release).toHaveBeenCalledExactlyOnceWith("e", "v");
    }
  });
});
