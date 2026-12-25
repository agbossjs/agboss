import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import { asFixture } from "../helpers/as-fixture.js";
import { beforeEach, describe, expect, it } from "vitest";
import { OwnBuild } from "../../src/app/own-build.js";
import { buildLookOf, holdStranded, STRANDED_PAGE } from "../../src/application/build-look.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { VirtualClock } from "../../src/testing/clock.js";
import {
  SeenStatus,
  SNAPSHOT_FORMAT_VERSION,
  snapshotHashOf,
  type ResumeSnapshot,
  type WorkflowResumeContract,
} from "../../src/resume/resume-snapshot.js";
import {
  StatusTrigger,
  ThreadStatus,
  type BuildStore,
  type ListedBuild,
  type LiveBuild,
  type RestingRoot,
  type RestingRootPage,
  type StrandedQuery,
} from "../../src/turns/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import {
  deploymentOf,
  type ApplicationDeploymentOptions,
} from "../../src/application/deployment.js";

/**
 * #1465: the builds look of the pause timers over a store that answers what a test says: who is alive, which roots rest
 * under another snapshot, which snapshots are stored. Nothing is held while one live build can continue a root.
 */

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

/** What an execution rests under: `b` of `w`. */
const OLD = snapshot({ w: flow() });
/** A build that removed `b`: cannot continue what rests there. */
const REMOVED = snapshot({ w: flow({ nodes: { a: asFixture(OLD.workflows.w?.nodes.a) } }) });
/** A build that changed nothing about `b`, only added a node. */
const ADDED = snapshot({
  w: flow({ nodes: { ...OLD.workflows.w?.nodes, z: { kind: "step", reads: [], scopes: [] } } }),
});
const sha = snapshotHashOf;

interface Calls {
  queries: StrandedQuery[];
  looked: number[];
  swept: [string, number][];
  found: [string, string][];
  beats: number;
  held: { tree: unknown; request: unknown; transition: unknown }[];
  warned: { code: string; message: string; subject: unknown }[];
  /** How many times the builds were listed. */
  listed: number;
}

let calls: Calls;
let clock: VirtualClock;
let live: LiveBuild[];
let builds: ListedBuild[];
let pages: RestingRootPage[];
let stored: Record<string, { format: number; payload: string }>;
let pauses: { workflow: string; nodeId: string; status: PauseStatus }[];
let records: Record<string, { threadId: string; workflow: string }>;

beforeEach(() => {
  calls = {
    queries: [],
    looked: [],
    swept: [],
    found: [],
    beats: 0,
    held: [],
    warned: [],
    listed: 0,
  };
  builds = [];
  clock = new VirtualClock();
  live = [];
  pages = [];
  stored = {};
  pauses = [{ workflow: "w", nodeId: "b", status: PauseStatus.Pending }];
  records = {};
});

const store = (): BuildStore => ({
  registerBuild: (registration) =>
    Promise.resolve({
      buildId: registration.buildId,
      snapshotHash: registration.snapshotHash,
      buildSequence: 2,
      isNew: true,
      drift: [],
    }),
  activateBuild: () => Promise.resolve(undefined),
  heartbeatBuild: () => {
    calls.beats += 1;
    return Promise.resolve(2);
  },
  retireInstance: () => Promise.resolve(),
  buildSequenceOf: () => Promise.resolve(2),
  listBuilds: () => {
    calls.listed += 1;
    return Promise.resolve(builds);
  },
  liveBuilds: (_, since) => {
    calls.looked.push(since);
    return Promise.resolve(live);
  },
  ensureSnapshot: () => Promise.resolve(),
  findSnapshot: (_, hash) => {
    calls.found.push(["find", hash]);
    const one = stored[hash];
    return Promise.resolve(
      one === undefined
        ? undefined
        : { snapshotHash: hash, snapshotFormatVersion: one.format, payload: one.payload },
    );
  },
  listSnapshots: () => Promise.resolve([]),
  stampExecution: () => Promise.reject(new Error("not used")),
  executionBuild: () => Promise.resolve(undefined),
  strandedRoots: (query) => {
    calls.queries.push(query);
    const index = query.after === undefined ? 0 : Number(query.after);
    return Promise.resolve(pages[index] ?? { items: [] });
  },
  restingCounts: () => Promise.resolve([]),
  forgetExecutionBuilds: () => Promise.resolve(0),
  sweepSnapshots: (application, since) => {
    calls.swept.push([application, since]);
    return Promise.resolve(0);
  },
});

const log = {
  info: () => undefined,
  warn: (code: string, message: string, subject?: unknown) =>
    calls.warned.push({ code, message, subject }),
  error: () => undefined,
};

const infrastructure = (): Infrastructure =>
  asFixture<Infrastructure>({
    pausedExecutions: {
      findAllByTenantIdAndRootExecutionId: () => Promise.resolve(pauses),
    },
    records: {
      findByTenantIdAndRunId: (_: string, runId: string) => Promise.resolve(records[runId]),
    },
    executionLeases: {
      raiseFrameworkHold: (tree: unknown, request: { reason: HoldReason }, transition: unknown) => {
        calls.held.push({ tree, request, transition });
        return Promise.resolve({ reason: request.reason, heldAt: 1, liftAt: null, holdEpoch: 1 });
      },
    },
    clock,
  });

/** This instance: the build of `snapshot`, rank 2, registered. */
async function own(mine: ResumeSnapshot = ADDED): Promise<OwnBuild> {
  const build = new OwnBuild({
    application: "shop",
    instanceId: "pod-1",
    buildId: "build-mine",
    snapshot: mine,
    snapshotHash: sha(mine),
    records: store(),
    clock,
    log,
  });
  await build.register({});
  calls.beats = 0;
  return build;
}

const alive = (
  snapshot: ResumeSnapshot,
  buildSequence: number,
  buildId = "build-x",
): LiveBuild => ({
  buildId,
  snapshotHash: sha(snapshot),
  buildSequence,
  instances: 1,
  canaryInstances: 0,
});
/** A build of which only a canary is alive. */
const canary = (...of: Parameters<typeof alive>): LiveBuild => ({
  ...alive(...of),
  canaryInstances: 1,
});
const root = (id: string, latest: ResumeSnapshot = OLD, buildSequence = 1): RestingRoot => ({
  tenantId: "t1",
  rootExecutionId: id,
  latest: { buildId: "build-old", snapshotHash: sha(latest), buildSequence },
});
const keep = (snapshotOf: ResumeSnapshot): void => {
  stored[sha(snapshotOf)] = {
    format: SNAPSHOT_FORMAT_VERSION,
    payload: JSON.stringify(snapshotOf),
  };
};
const record = (id: string, workflow = "w"): void => {
  records[id] = { threadId: `thread-${id}`, workflow };
};

describe("the stranded scan", () => {
  it("holds nothing when no build is alive, and does not ask the store for roots", async () => {
    pages = [{ items: [root("r1")] }];

    const result = await holdStranded(await own(), infrastructure(), log);

    expect(result).toEqual({ held: 0 });
    expect(calls.queries).toEqual([]);
  });

  it("asks for the roots under no live snapshot or above the highest live rank, a page at a time", async () => {
    live = [alive(ADDED, 3, "b1"), alive(ADDED, 7, "b2"), alive(REMOVED, 5, "b3")];
    const build = await own();

    await holdStranded(build, infrastructure(), log, "cursor-1");

    expect(calls.queries).toEqual([
      {
        application: "shop",
        liveSnapshotHashes: [sha(ADDED), sha(REMOVED)],
        highestLiveSequence: 7,
        limit: STRANDED_PAGE,
        after: "cursor-1",
      },
    ]);
    expect(STRANDED_PAGE).toBe(50);
  });

  it("reads who is alive since the liveness window", async () => {
    live = [alive(ADDED, 2)];
    const build = await own();

    await holdStranded(build, infrastructure(), log);

    expect(calls.looked).toEqual([build.aliveSince()]);
  });

  it("goes through four pages a tick and hands the cursor to the next tick", async () => {
    live = [alive(ADDED, 2)];
    pages = [
      { items: [], next: "1" },
      { items: [], next: "2" },
      { items: [], next: "3" },
      { items: [], next: "4" },
      { items: [], next: "5" },
    ];

    const first = await holdStranded(await own(), infrastructure(), log);

    expect(calls.queries.map((query) => query.after)).toEqual([undefined, "1", "2", "3"]);
    expect(first).toEqual({ held: 0, next: "4" });
  });

  it("stops at the last page and says there is no cursor", async () => {
    live = [alive(ADDED, 2)];
    pages = [{ items: [], next: "1" }, { items: [] }, { items: [], next: "9" }];

    const result = await holdStranded(await own(), infrastructure(), log);

    expect(calls.queries).toHaveLength(2);
    expect(result).toEqual({ held: 0, next: undefined });
  });

  it("leaves a root with no pending pause, and a root with no record, alone", async () => {
    live = [alive(REMOVED, 2)];
    keep(OLD);
    pages = [{ items: [root("done"), root("nobody")] }];
    record("done");
    pauses = [{ workflow: "w", nodeId: "b", status: PauseStatus.Resolved }];

    expect(await holdStranded(await own(REMOVED), infrastructure(), log)).toEqual({
      held: 0,
      next: undefined,
    });
    pauses = [{ workflow: "w", nodeId: "b", status: PauseStatus.Pending }];
    delete records.done;
    expect(await holdStranded(await own(REMOVED), infrastructure(), log)).toEqual({
      held: 0,
      next: undefined,
    });
    expect(calls.held).toEqual([]);
  });

  it("a root with no pending pause is no root to hold, even under a build of a lower rank", async () => {
    live = [alive(ADDED, 1)];
    keep(OLD);
    pages = [{ items: [root("r1", OLD, 3)] }];
    record("r1");
    pauses = [];

    expect(await holdStranded(await own(), infrastructure(), log)).toEqual({
      held: 0,
      next: undefined,
    });
    expect(calls.held).toEqual([]);
  });

  it("#1665: a build whose only worker is a canary is none to wait for; with a primary beside it, it is", async () => {
    live = [alive(REMOVED, 2, "build-mine"), canary(OLD, 7, "build-canary")];
    keep(OLD);
    pages = [{ items: [root("r1")] }];
    record("r1");

    await holdStranded(await own(REMOVED), infrastructure(), log);

    expect(calls.queries[0]).toMatchObject({
      liveSnapshotHashes: [sha(REMOVED)],
      highestLiveSequence: 2,
    });
    expect(calls.held).toHaveLength(1);

    calls.held = [];
    pages = [{ items: [root("r1")] }];
    live = [alive(REMOVED, 2, "build-mine"), { ...canary(OLD, 7, "build-canary"), instances: 2 }];
    await holdStranded(await own(REMOVED), infrastructure(), log);
    expect(calls.held).toEqual([]);
  });

  it("#1665: holds nothing while canaries alone are alive: a primary may only be on its way", async () => {
    live = [canary(REMOVED, 2)];
    pages = [{ items: [root("r1")] }];

    expect(await holdStranded(await own(REMOVED), infrastructure(), log)).toEqual({ held: 0 });
    expect(calls.queries).toEqual([]);
  });

  describe("an instance that has not registered its build", () => {
    const unregistered = (): OwnBuild =>
      new OwnBuild({
        application: "shop",
        instanceId: "pod-1",
        buildId: "build-mine",
        snapshot: ADDED,
        snapshotHash: sha(ADDED),
        records: store(),
        clock,
        log,
      });

    it("reads the live build from the store and holds nothing a live build can continue", async () => {
      live = [alive(ADDED, 2)];
      keep(OLD);
      keep(ADDED);
      pages = [{ items: [root("r1")] }];
      record("r1");

      expect(await holdStranded(unregistered(), infrastructure(), log)).toEqual({
        held: 0,
        next: undefined,
      });
    });

    it("holds with no build named as the one that held", async () => {
      live = [alive(REMOVED, 2)];
      keep(OLD);
      keep(REMOVED);
      pages = [{ items: [root("r1")] }];
      record("r1");

      await holdStranded(unregistered(), infrastructure(), log);

      expect(calls.held).toHaveLength(1);
      expect(calls.held[0]?.request).toStrictEqual({
        reason: HoldReason.NoCompatibleBuild,
        heldByBuildId: undefined,
      });
    });
  });

  it("holds what no live build can continue: durable, naming the build, with its history row, logged once", async () => {
    live = [alive(REMOVED, 2)];
    keep(OLD);
    pages = [{ items: [root("r1"), root("r2")] }];
    record("r1");
    record("r2");

    const result = await holdStranded(await own(REMOVED), infrastructure(), log);

    expect(result).toEqual({ held: 2, next: undefined });
    expect(calls.held[0]).toEqual({
      tree: { tenantId: "t1", rootExecutionId: "r1" },
      request: { reason: HoldReason.NoCompatibleBuild, heldByBuildId: "build-mine" },
      transition: {
        tenantId: "t1",
        threadId: "thread-r1",
        toStatus: ThreadStatus.Held,
        trigger: StatusTrigger.Hold,
        reason: HoldReason.NoCompatibleBuild,
      },
    });
    expect(calls.warned).toHaveLength(2);
    expect(calls.warned[0]).toEqual({
      code: "execution.held",
      message: `execution r1 is held by the framework (${HoldReason.NoCompatibleBuild}): no build alive can continue it — deploy one that can, or roll back (agboss snapshots activate), then lift the hold`,
      subject: { executionId: "r1", tenantId: "t1" },
    });
  });

  it("holds nothing while ONE live build can continue it", async () => {
    live = [alive(REMOVED, 2, "build-mine"), alive(ADDED, 3, "build-compatible")];
    keep(OLD);
    keep(ADDED);
    pages = [{ items: [root("r1")] }];
    record("r1");

    await holdStranded(await own(REMOVED), infrastructure(), log);

    expect(calls.held).toEqual([]);
  });

  it("a live build of a lower rank than the root's cannot continue it", async () => {
    live = [alive(ADDED, 2)];
    keep(OLD);
    pages = [{ items: [root("r1", OLD, 3)] }];
    record("r1");

    await holdStranded(await own(), infrastructure(), log);

    expect(calls.held).toHaveLength(1);
  });

  it("a live build of the very rank of the root's is compared, not refused for its rank", async () => {
    live = [alive(ADDED, 3)];
    keep(OLD);
    pages = [{ items: [root("r1", OLD, 3)] }];
    record("r1");

    await holdStranded(await own(), infrastructure(), log);

    expect(calls.held).toEqual([]);
  });

  it("a live build under the very snapshot the root rests under continues it, no snapshot read", async () => {
    live = [alive(OLD, 2)];
    pages = [{ items: [root("r1", OLD, 1)] }];
    record("r1");

    await holdStranded(await own(), infrastructure(), log);

    expect(calls.held).toEqual([]);
    expect(calls.found).toEqual([]);
  });

  it("the snapshot of the root that nobody can read holds nothing: a guess is no hold", async () => {
    live = [alive(REMOVED, 2)];
    pages = [{ items: [root("missing")] }];
    record("missing");
    stored[sha(OLD)] = { format: SNAPSHOT_FORMAT_VERSION + 1, payload: "{}" };

    await holdStranded(await own(REMOVED), infrastructure(), log);

    expect(calls.held).toEqual([]);
  });

  it("a newer build alive that this one cannot read may continue it: nothing is held", async () => {
    const unread = snapshot({ w: flow(), other: flow() });
    live = [alive(unread, 9, "build-unread")];
    keep(OLD);
    stored[sha(unread)] = { format: SNAPSHOT_FORMAT_VERSION + 1, payload: "{}" };
    pages = [{ items: [root("r1")] }];
    record("r1");

    await holdStranded(await own(), infrastructure(), log);

    expect(calls.held).toEqual([]);
  });

  it("a live build of another snapshot is read from the store, this one's own from memory", async () => {
    live = [alive(ADDED, 2), alive(REMOVED, 5, "build-b")];
    keep(OLD);
    keep(REMOVED);
    pages = [{ items: [root("r1")] }];
    record("r1");

    await holdStranded(await own(), infrastructure(), log);

    expect(new Set(calls.found.map(([, hash]) => hash))).toEqual(new Set([sha(OLD), sha(REMOVED)]));
    expect(calls.held).toEqual([]);
  });

  it("a root held for every pause it rests at: one point that cannot continue is enough", async () => {
    live = [alive(REMOVED, 2)];
    keep(OLD);
    pages = [{ items: [root("r1")] }];
    record("r1");
    pauses = [
      { workflow: "w", nodeId: "a", status: PauseStatus.Pending },
      { workflow: "w", nodeId: "b", status: PauseStatus.Pending },
    ];

    await holdStranded(await own(REMOVED), infrastructure(), log);

    expect(calls.held).toHaveLength(1);
  });

  it("compares what the root of the tree hands down to the child the pause rests in", async () => {
    const child = (handed: string) =>
      snapshot({ root: flow({ piiHandedDown: handed }), child: flow() });
    live = [alive(child("new"), 2)];
    keep(child("old"));
    pages = [{ items: [root("r1", child("old"))] }];
    record("r1", "root");
    pauses = [{ workflow: "child", nodeId: "b", status: PauseStatus.Pending }];

    await holdStranded(await own(child("new")), infrastructure(), log);

    expect(calls.held).toHaveLength(1);
  });

  it("a scope the old build held that the new one cannot read is held, a scope kept is not", async () => {
    const held = snapshot({
      w: flow({
        nodes: {
          a: { kind: "step", reads: [], scopes: [] },
          b: {
            kind: "step",
            reads: [{ slot: "X", isRequired: true, isHistory: false }],
            scopes: [[{ slot: "X", status: SeenStatus.Current }]],
          },
        },
      }),
    });
    live = [alive(ADDED, 2)];
    keep(held);
    pages = [{ items: [root("r1", held)] }];
    record("r1");

    await holdStranded(await own(), infrastructure(), log);

    expect(calls.held).toEqual([]);
  });
});

describe("the look", () => {
  it("is the builds look, beats each tick, and holds from the cursor it was left", async () => {
    live = [alive(ADDED, 2)];
    pages = [{ items: [], next: "1" }, { items: [], next: "2" }, { items: [] }];
    const build = await own();
    const look = buildLookOf(build, infrastructure(), log);

    await look.run();
    await look.run();

    expect(look.name).toBe("builds");
    // the first tick ends at a page with no cursor: the second starts over
    expect(calls.queries.map((query) => query.after)).toEqual([
      undefined,
      "1",
      "2",
      undefined,
      "1",
      "2",
    ]);
    expect(calls.beats).toBe(0);
  });

  it("sweeps the snapshots nothing names at the first tick, then every ten minutes", async () => {
    live = [alive(ADDED, 2)];
    const build = await own();
    const look = buildLookOf(build, infrastructure(), log);

    await look.run();
    expect(calls.swept).toEqual([["shop", build.aliveSince()]]);

    await clock.advance("599999ms");
    await look.run();
    expect(calls.swept).toHaveLength(1);

    await clock.advance("1ms");
    await look.run();
    expect(calls.swept).toHaveLength(2);
    expect(calls.swept[1]).toEqual(["shop", build.aliveSince()]);

    await clock.advance(minutes(11));
    await look.run();
    expect(calls.swept).toHaveLength(3);
  });

  it("an instance that registered no build is no build alive: it beats, holds and sweeps nothing", async () => {
    live = [alive(OLD, 1)];
    pages = [{ items: [root("r1", OLD, 1)] }];
    record("r1");
    const unregistered = new OwnBuild({
      application: "shop",
      instanceId: "pod-operator",
      buildId: "build-operator",
      snapshot: ADDED,
      snapshotHash: sha(ADDED),
      records: store(),
      clock,
      log,
    });
    const look = buildLookOf(unregistered, infrastructure(), log);

    await look.run();
    await clock.advance(minutes(11));
    await look.run();

    expect(calls).toMatchObject({ queries: [], looked: [], swept: [], held: [], beats: 0 });
  });

  it("renews the beat when it is due", async () => {
    live = [alive(ADDED, 2)];
    const build = await own();
    const look = buildLookOf(build, infrastructure(), log);

    await clock.advance(seconds(31));
    await look.run();

    expect(calls.beats).toBe(1);
  });
});

describe("an application that scales to zero (#1465, #786)", () => {
  /** Rank 2, `registered` ms before now, with the deployment `options`; its snapshot cannot continue what rests at `b` of OLD. */
  async function scaled(options: ApplicationDeploymentOptions, registered = 0): Promise<OwnBuild> {
    const mine = new OwnBuild({
      application: "shop",
      instanceId: "pod-1",
      buildId: "build-mine",
      snapshot: REMOVED,
      snapshotHash: sha(REMOVED),
      records: store(),
      deployment: deploymentOf(options),
      clock,
      log,
    });
    await mine.register({});
    builds = [
      { buildId: "build-old", snapshotHash: sha(OLD), buildSequence: 1, registeredAt: 0 },
      {
        buildId: "build-mine",
        snapshotHash: sha(REMOVED),
        buildSequence: 2,
        registeredAt: clock.now().getTime() - registered,
      },
    ];
    calls.listed = 0;
    return mine;
  }

  const strandedUnderOld = (): void => {
    live = [alive(REMOVED, 2, "build-mine")];
    keep(OLD);
    keep(REMOVED);
    pages = [{ items: [root("r1")] }];
    record("r1");
  };

  it("lists the builds only when the rule needs them: an application that does not scale to zero holds at once and never asks", async () => {
    strandedUnderOld();

    const result = await holdStranded(await scaled({}), infrastructure(), log);

    expect(result.held).toBe(1);
    expect(calls.listed).toBe(0);
  });

  it("does not hold what an older build left until the build that looks has been registered for the liveness TTL", async () => {
    strandedUnderOld();
    const build = await scaled({ scaleToZero: true }, seconds(149));

    expect((await holdStranded(build, infrastructure(), log)).held).toBe(0);
    expect(calls.listed).toBe(1);

    await clock.advance(seconds(1));
    expect((await holdStranded(build, infrastructure(), log)).held).toBe(1);
  });

  it("holds it at once when the TTL was set shorter", async () => {
    strandedUnderOld();
    const build = await scaled({ scaleToZero: true, livenessTtl: seconds(40) }, seconds(40));

    expect((await holdStranded(build, infrastructure(), log)).held).toBe(1);
  });

  it("never holds an older build's execution for want of a live instance when older builds may be woken", async () => {
    strandedUnderOld();
    const build = await scaled(
      { scaleToZero: true, allowScaledToZeroOlderBuilds: true },
      minutes(60),
    );

    expect((await holdStranded(build, infrastructure(), log)).held).toBe(0);
  });

  it("allowScaledToZeroOlderBuilds alone changes nothing: it holds at once", async () => {
    strandedUnderOld();
    const build = await scaled({ allowScaledToZeroOlderBuilds: true }, minutes(60));

    expect((await holdStranded(build, infrastructure(), log)).held).toBe(1);
  });

  it("does not hold what rests under the highest registered build while no instance of it is alive: it is asleep", async () => {
    // the one live instance is the older rank 1; the execution was taken last by rank 3, the highest registered
    live = [alive(OLD, 1, "build-old")];
    keep(OLD);
    keep(REMOVED);
    pages = [{ items: [root("r1", REMOVED, 3)] }];
    record("r1");
    const old = new OwnBuild({
      application: "shop",
      instanceId: "pod-1",
      buildId: "build-old",
      snapshot: OLD,
      snapshotHash: sha(OLD),
      records: store(),
      deployment: deploymentOf({ scaleToZero: true }),
      clock,
      log,
    });
    await old.register({});
    builds = [
      { buildId: "build-old", snapshotHash: sha(OLD), buildSequence: 1, registeredAt: 0 },
      { buildId: "build-top", snapshotHash: sha(REMOVED), buildSequence: 3, registeredAt: 0 },
    ];

    expect((await holdStranded(old, infrastructure(), log)).held).toBe(0);
  });

  it("holds the same execution when the application does not scale to zero (the rank is above every live build)", async () => {
    live = [alive(OLD, 1, "build-old")];
    keep(OLD);
    keep(REMOVED);
    pages = [{ items: [root("r1", REMOVED, 3)] }];
    record("r1");
    const old = new OwnBuild({
      application: "shop",
      instanceId: "pod-1",
      buildId: "build-old",
      snapshot: OLD,
      snapshotHash: sha(OLD),
      records: store(),
      clock,
      log,
    });
    await old.register({});

    expect((await holdStranded(old, infrastructure(), log)).held).toBe(1);
  });

  it("an instance that registered nothing is given no grace: it holds, and does not fail for want of a build of its own", async () => {
    strandedUnderOld();
    const unregistered = new OwnBuild({
      application: "shop",
      instanceId: "pod-1",
      buildId: "build-mine",
      snapshot: REMOVED,
      snapshotHash: sha(REMOVED),
      records: store(),
      deployment: deploymentOf({ scaleToZero: true }),
      clock,
      log,
    });
    builds = [
      { buildId: "build-old", snapshotHash: sha(OLD), buildSequence: 1, registeredAt: 0 },
      {
        buildId: "build-mine",
        snapshotHash: sha(REMOVED),
        buildSequence: 2,
        registeredAt: clock.now().getTime(),
      },
    ];

    expect((await holdStranded(unregistered, infrastructure(), log)).held).toBe(1);
  });
});
