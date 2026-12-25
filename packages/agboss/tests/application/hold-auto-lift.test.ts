/**
 * #1552 AC2 (a): the strict proof before a held tree is lifted without an operator. Each check fails closed, in its
 * order: the policy (on, old enough, attempts left), the build (registered, not the one that held it — by build id,
 * manifest hash or a workflow's `configHash` —, of a rank not below the tree's last, reading its snapshot, every
 * resting point continuing), the model snapshot (an attested or overridden build only), the checkpoint (opens, its
 * values fit). Never a guess: a fact that cannot be read refuses the lift.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { OwnBuild } from "../../src/app/own-build.js";
import {
  autoLiftRefusalOf,
  type AutoLiftFacts,
  type AutoLiftSources,
  type HoldProbe,
} from "../../src/application/hold-auto-lift.js";
import { resolvedHoldPolicy } from "../../src/application/hold-policy.js";
import { HoldReason, type HeldTree } from "../../src/infrastructure/execution-hold.js";
import { PauseStatus, type PauseRecord } from "../../src/infrastructure/pause-record.js";
import { BuildStatus, type StartedBuild } from "../../src/manifest/build-status.js";
import {
  SNAPSHOT_FORMAT_VERSION,
  snapshotHashOf,
  type ResumeSnapshot,
  type WorkflowResumeContract,
} from "../../src/resume/resume-snapshot.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { BuildRef, BuildStore, ExecutionBuild, Turn } from "../../src/turns/index.js";
import { minutes } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const flow = (over: Partial<WorkflowResumeContract> = {}): WorkflowResumeContract => ({
  starts: ["a"],
  nodes: {
    a: { kind: "step", reads: [], scopes: [] },
    b: { kind: "step", reads: [], scopes: [] },
  },
  edges: [{ from: "a", to: "b", kind: "next", writes: [] }],
  schemas: {},
  launches: [],
  errorHandlers: [],
  contexts: { tenant: {}, execution: {} },
  limits: { maxSteps: 10 },
  piiHandedDown: "",
  fileProcessors: {},
  ...over,
});
const snapshot = (workflows: Record<string, WorkflowResumeContract>): ResumeSnapshot => ({
  snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
  application: "shop",
  workflows,
});

/** What the tree rests under: `b` of `w`. */
const OLD = snapshot({ w: flow() });
/** A build that removed `b`: it cannot continue what rests there. */
const REMOVED = snapshot({ w: flow({ nodes: { a: asFixture(OLD.workflows.w?.nodes.a) } }) });
/** A build that only added a node. */
const ADDED = snapshot({
  w: flow({ nodes: { ...OLD.workflows.w?.nodes, z: { kind: "step", reads: [], scopes: [] } } }),
});

let clock: VirtualClock;
let taken: ExecutionBuild | undefined;
let stored: Record<string, ResumeSnapshot | { format: number }>;
let rank: number;

beforeEach(() => {
  clock = new VirtualClock();
  rank = 5;
  stored = { [snapshotHashOf(OLD)]: OLD };
  taken = {
    application: "shop",
    started: { buildId: "build-1", snapshotHash: snapshotHashOf(OLD), buildSequence: 1 },
    latest: { buildId: "build-1", snapshotHash: snapshotHashOf(OLD), buildSequence: 1 },
  };
});

const store = (): BuildStore =>
  asFixture<BuildStore>({
    registerBuild: (registration: { buildId: string; snapshotHash: string }) =>
      Promise.resolve({ ...registration, buildSequence: rank, isNew: true, drift: [] }),
    heartbeatBuild: () => Promise.resolve(rank),
    buildSequenceOf: () => Promise.resolve(rank),
    executionBuild: () => Promise.resolve(taken),
    ensureSnapshot: () => Promise.resolve(),
    findSnapshot: (_: string, hash: string) => {
      const one = stored[hash];
      if (one === undefined) return Promise.resolve(undefined);
      return Promise.resolve(
        "format" in one
          ? { snapshotHash: hash, snapshotFormatVersion: one.format, payload: "{}" }
          : {
              snapshotHash: hash,
              snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
              payload: JSON.stringify(one),
            },
      );
    },
  });

/** This instance: build `build-3` of `mine`, registered unless `registers` is false. */
async function ownOf(mine: ResumeSnapshot = ADDED, registers = true): Promise<OwnBuild> {
  const own = new OwnBuild({
    application: "shop",
    instanceId: "pod-1",
    buildId: "build-3",
    snapshot: mine,
    snapshotHash: snapshotHashOf(mine),
    records: store(),
    clock,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    registers,
  });
  await own.register({});
  return own;
}

const sourcesOf = async (
  over: Partial<AutoLiftSources> = {},
  mine: ResumeSnapshot = ADDED,
): Promise<AutoLiftSources> => ({
  own: await ownOf(mine),
  build: { status: BuildStatus.Attested, buildId: "manifest-3" },
  configHashes: new Set(["config-w-3"]),
  pausedExecutions: {
    findAllByTenantIdAndRootExecutionId: () =>
      Promise.resolve(
        asFixture<readonly PauseRecord[]>([
          { workflow: "w", nodeId: "b", status: PauseStatus.Pending },
        ]),
      ),
  },
  ...over,
});

const HELD_AT = Date.parse("2026-01-01T00:00:00.000Z");

const treeOf = (over: Partial<HeldTree["hold"]> = {}): HeldTree => ({
  tenantId: "acme",
  rootExecutionId: "root-1",
  hold: {
    reason: HoldReason.NoCompatibleBuild,
    heldByBuildId: "build-2",
    heldAt: HELD_AT,
    liftAt: null,
    holdEpoch: 1,
    ...over,
  },
});

const FITS: HoldProbe = { isReadable: true, doValuesFit: true };

const factsOf = (over: Partial<AutoLiftFacts> = {}): AutoLiftFacts => {
  const tree = over.tree ?? treeOf();
  return {
    tree,
    record: asFixture<Turn>({ workflow: "w", threadId: "thread-1" }),
    policy: resolvedHoldPolicy(tree.hold.reason, undefined, undefined),
    now: HELD_AT + minutes(1),
    probe: () => Promise.resolve(FITS),
    ...over,
  };
};

describe("#1552 AC2 (a): a lift is proven", () => {
  it("a compatible build of a higher rank, another id, a readable checkpoint whose values fit: lifted", async () => {
    expect(await autoLiftRefusalOf(await sourcesOf(), factsOf())).toBeUndefined();
  });

  it("the same snapshot as the tree's last build (a rollback) continues it too", async () => {
    expect(await autoLiftRefusalOf(await sourcesOf({}, OLD), factsOf())).toBeUndefined();
  });

  it("a tree that rests at no pause (held mid-pass) has no resting point to check: its checkpoint decides", async () => {
    const sources = await sourcesOf({
      pausedExecutions: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
    });

    expect(await autoLiftRefusalOf(sources, factsOf())).toBeUndefined();
  });
});

describe("#1665: a tree pinned to a build or a profile", () => {
  const gone = treeOf({ reason: HoldReason.VariantUnavailable, heldByBuildId: "build-3" });

  it("is never lifted by an instance that may not move it, whatever it proves", async () => {
    const sources = await sourcesOf({ canMove: (tree) => Promise.resolve(tree !== gone) });

    expect(await autoLiftRefusalOf(sources, factsOf({ tree: gone }))).toBe("pinned-elsewhere");
    expect(await autoLiftRefusalOf(sources, factsOf())).toBeUndefined();
  });

  it("is lifted by the build that held it once that build may move it: nothing of the build was wrong", async () => {
    const sources = await sourcesOf({ canMove: () => Promise.resolve(true) });

    expect(await autoLiftRefusalOf(sources, factsOf({ tree: gone }))).toBeUndefined();
  });

  it("is lifted though no build took it yet: its worker died as it began; a tree held for another reason is not", async () => {
    taken = undefined;
    const sources = await sourcesOf({ canMove: () => Promise.resolve(true) });

    expect(await autoLiftRefusalOf(sources, factsOf({ tree: gone }))).toBeUndefined();
    expect(await autoLiftRefusalOf(sources, factsOf())).toBe("lower-rank");
  });
});

describe("#1552 AC2 (a): the policy refuses", () => {
  it("a reason whose lift is off", async () => {
    const tree = treeOf({ reason: HoldReason.CheckpointUnreadable });
    const facts = factsOf({
      tree,
      policy: resolvedHoldPolicy(tree.hold.reason, undefined, undefined),
    });

    expect(await autoLiftRefusalOf(await sourcesOf(), facts)).toBe("disabled");
  });

  it("a hold younger than minHoldAge; old enough to the millisecond is lifted", async () => {
    const policy = resolvedHoldPolicy(HoldReason.NoCompatibleBuild, undefined, {
      [HoldReason.NoCompatibleBuild]: { autoLift: { enabled: true, minHoldAge: minutes(10) } },
    });
    const sources = await sourcesOf();

    expect(
      await autoLiftRefusalOf(sources, factsOf({ policy, now: HELD_AT + minutes(10) - 1 })),
    ).toBe("too-young");
    expect(
      await autoLiftRefusalOf(sources, factsOf({ policy, now: HELD_AT + minutes(10) })),
    ).toBeUndefined();
  });

  it("a tree held more often than maxAttempts waits for an operator: no lift loop", async () => {
    const sources = await sourcesOf();

    expect(
      await autoLiftRefusalOf(sources, factsOf({ tree: treeOf({ holdEpoch: 3 }) })),
    ).toBeUndefined();
    expect(await autoLiftRefusalOf(sources, factsOf({ tree: treeOf({ holdEpoch: 4 }) }))).toBe(
      "attempts-spent",
    );
  });
});

describe("#1552 AC2 (a): the build refuses", () => {
  it.each([
    ["the build id of this instance", "build-3"],
    ["the manifest hash of this instance", "manifest-3"],
    ["a workflow's configHash of this instance", "config-w-3"],
  ])("never onto the build that held it: %s", async (_, heldBy) => {
    expect(
      await autoLiftRefusalOf(
        await sourcesOf(),
        factsOf({ tree: treeOf({ heldByBuildId: heldBy }) }),
      ),
    ).toBe("same-build");
  });

  it("a hold that names no build cannot be proven another's", async () => {
    expect(
      await autoLiftRefusalOf(
        await sourcesOf(),
        factsOf({ tree: treeOf({ heldByBuildId: undefined }) }),
      ),
    ).toBe("same-build");
  });

  it("an instance that registered no build (an operator's read) lifts nothing", async () => {
    const own = await ownOf(ADDED, false);

    expect(await autoLiftRefusalOf(await sourcesOf({ own }), factsOf())).toBe("unregistered");
  });

  it("a rank below the build that took the tree last, and a tree no build took", async () => {
    const sources = await sourcesOf();
    taken = {
      application: "shop",
      started: { buildId: "build-1", snapshotHash: snapshotHashOf(OLD), buildSequence: 1 },
      latest: { buildId: "build-4", snapshotHash: snapshotHashOf(OLD), buildSequence: 6 },
    };
    expect(await autoLiftRefusalOf(sources, factsOf())).toBe("lower-rank");
    taken = { ...taken, latest: { ...taken.latest, buildSequence: 5 } };
    expect(await autoLiftRefusalOf(sources, factsOf())).toBeUndefined();
    taken = undefined;
    expect(await autoLiftRefusalOf(sources, factsOf())).toBe("lower-rank");
  });

  it("a snapshot this build cannot read: missing, or of a newer format", async () => {
    const sources = await sourcesOf();
    const latest: BuildRef = { buildId: "build-1", snapshotHash: "unknown", buildSequence: 1 };
    taken = { application: "shop", started: latest, latest };
    expect(await autoLiftRefusalOf(sources, factsOf())).toBe("unreadable-snapshot");
    stored.newer = { format: SNAPSHOT_FORMAT_VERSION + 1 };
    const newer: BuildRef = { ...latest, snapshotHash: "newer" };
    taken = { application: "shop", started: newer, latest: newer };
    expect(await autoLiftRefusalOf(sources, factsOf())).toBe("unreadable-snapshot");
  });

  it("a resting point this build's graph no longer continues", async () => {
    expect(await autoLiftRefusalOf(await sourcesOf({}, REMOVED), factsOf())).toBe("resting-point");
  });
});

describe("#1552 AC2 (a): the checkpoint refuses", () => {
  it("a tree whose root workflow this build does not have", async () => {
    expect(await autoLiftRefusalOf(await sourcesOf(), factsOf({ probe: undefined }))).toBe(
      "unknown-workflow",
    );
  });

  it("a checkpoint no key opens", async () => {
    const probe = () => Promise.resolve({ isReadable: false, doValuesFit: false });

    expect(await autoLiftRefusalOf(await sourcesOf(), factsOf({ probe }))).toBe(
      "checkpoint-unreadable",
    );
  });

  it("a restored value that does not fit this build's DTO: re-holding is not risked", async () => {
    const tree = treeOf({ reason: HoldReason.RestoredValueInvalid });
    const facts = factsOf({
      tree,
      policy: resolvedHoldPolicy(tree.hold.reason, undefined, undefined),
      probe: () => Promise.resolve({ isReadable: true, doValuesFit: false }),
    });

    expect(await autoLiftRefusalOf(await sourcesOf(), facts)).toBe("values-unfit");
  });
});

describe("#1552 AC2 (a): a mismatched model snapshot", () => {
  const tree = treeOf({ reason: HoldReason.ModelSnapshotMismatch, heldByBuildId: "manifest-2" });
  const facts = () =>
    factsOf({ tree, policy: resolvedHoldPolicy(tree.hold.reason, undefined, undefined) });

  it.each([
    [BuildStatus.Attested, undefined],
    [BuildStatus.Overridden, undefined],
    [BuildStatus.Unattested, "unsealed-model"],
  ])("a build %s: %s", async (status, refusal) => {
    const build: StartedBuild = { status, buildId: "manifest-3" };

    expect(await autoLiftRefusalOf(await sourcesOf({ build }), facts())).toBe(refusal);
  });

  it("an instance with no checked manifest at all is no attested build", async () => {
    expect(await autoLiftRefusalOf(await sourcesOf({ build: undefined }), facts())).toBe(
      "unsealed-model",
    );
  });

  it("the attested build that held it is refused for being it", async () => {
    const same = treeOf({ reason: HoldReason.ModelSnapshotMismatch, heldByBuildId: "manifest-3" });
    const sameFacts = factsOf({
      tree: same,
      policy: resolvedHoldPolicy(same.hold.reason, undefined, undefined),
    });

    expect(await autoLiftRefusalOf(await sourcesOf(), sameFacts)).toBe("same-build");
  });
});

describe("#1552 AC2 (a): the proof's edges", () => {
  it("a reason other than a model snapshot needs no attested build: an unattested one, or none checked at all, lifts", async () => {
    expect(
      await autoLiftRefusalOf(
        await sourcesOf({ build: { status: BuildStatus.Unattested } }),
        factsOf(),
      ),
    ).toBeUndefined();
    expect(
      await autoLiftRefusalOf(await sourcesOf({ build: undefined }), factsOf()),
    ).toBeUndefined();
  });

  it("the rank is read again from the store, not the instance's cache: a rollback's new rank counts at once", async () => {
    const sources = await sourcesOf();
    const latest: BuildRef = {
      buildId: "build-4",
      snapshotHash: snapshotHashOf(OLD),
      buildSequence: 6,
    };
    taken = { application: "shop", started: latest, latest };
    expect(await autoLiftRefusalOf(sources, factsOf())).toBe("lower-rank");
    // `agboss snapshots activate` gave this build the highest rank meanwhile
    rank = 7;

    expect(await autoLiftRefusalOf(sources, factsOf())).toBeUndefined();
  });

  it("a root whose record is gone names no workflow: refused before any resting point is read", async () => {
    expect(await autoLiftRefusalOf(await sourcesOf(), factsOf({ record: undefined }))).toBe(
      "unknown-workflow",
    );
  });
});
