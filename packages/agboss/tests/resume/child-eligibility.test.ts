import { beforeEach, describe, expect, it } from "vitest";
import type { ChildClaimEligibility } from "../../src/infrastructure/child-claim.js";
import { eligibilityOf } from "../../src/app/remote/child-eligibility.js";
import { OwnBuild, RANK_REFRESH_EVERY } from "../../src/app/own-build.js";
import { ms } from "../../src/units/index.js";
import {
  SNAPSHOT_FORMAT_VERSION,
  type ResumeNode,
  type ResumeSnapshot,
  type WorkflowResumeContract,
} from "../../src/resume/resume-snapshot.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { ListedBuild, BuildStore } from "../../src/turns/index.js";

/**
 * #1465 part 2: what a build may claim of the child queue — the `(snapshotHash, entryKey)` pairs of every stored snapshot
 * its own can continue a child from, read from the store at most every five seconds, per snapshot once; and its rank.
 */

const node = (over: Partial<ResumeNode> = {}): ResumeNode => ({
  kind: "step",
  reads: [],
  scopes: [],
  ...over,
});

const flow = (over: Partial<WorkflowResumeContract> = {}): WorkflowResumeContract => ({
  starts: ["start"],
  nodes: { start: node() },
  edges: [],
  schemas: {},
  launches: [],
  errorHandlers: [],
  contexts: { tenant: {}, execution: {} },
  limits: { maxSteps: 10 },
  piiHandedDown: "",
  fileProcessors: {},
  ...over,
});

const launching = (kind = "workflow"): WorkflowResumeContract =>
  flow({
    nodes: { start: node(), launch: node({ kind, child: { workflow: "pay", outputs: [] } }) },
  });

const snapshot = (order: WorkflowResumeContract): ResumeSnapshot => ({
  snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
  application: "shop",
  workflows: { order, pay: flow() },
});

const MINE = snapshot(launching());
const KEY = "order:order:launch";
/** A child kept for its own snapshot (#1614): listed for this build's snapshot, never for one it proved compatible. */
const OWN = "order:order:launch!own-snapshot";

/** The snapshots a claim lists, each once. */
const snapshotsOf = ({
  entries,
}: {
  readonly entries: readonly { readonly snapshotHash: string }[];
}) => [...new Set(entries.map((entry) => entry.snapshotHash))];

let clock: VirtualClock;
let listed: number;
let reads: string[];
let rank: number | undefined;
let builds: ListedBuild[];
let rows: Record<string, { format: number; payload: string }>;
let warned: string[];
let warnedText: string[];
let newer: number;

beforeEach(() => {
  clock = new VirtualClock();
  listed = 0;
  reads = [];
  rank = 4;
  builds = [];
  rows = {};
  warned = [];
  warnedText = [];
  newer = 0;
});

const listing = (buildId: string, snapshotHash: string, buildSequence: number): ListedBuild => ({
  buildId,
  snapshotHash,
  buildSequence,
  registeredAt: 0,
});

const store = (): BuildStore => ({
  registerBuild: () =>
    Promise.resolve({
      buildId: "mine",
      snapshotHash: "h-mine",
      buildSequence: 4,
      isNew: true,
      drift: [],
    }),
  activateBuild: () => Promise.resolve(undefined),
  listBuilds: () => {
    listed += 1;
    return Promise.resolve(builds);
  },
  heartbeatBuild: () => Promise.resolve(4),
  retireInstance: () => Promise.resolve(),
  buildSequenceOf: () => Promise.resolve(rank),
  liveBuilds: () => Promise.resolve([]),
  ensureSnapshot: () => Promise.resolve(),
  findSnapshot: (_, hash) => {
    reads.push(hash);
    const row = rows[hash];
    return Promise.resolve(
      row === undefined
        ? undefined
        : { snapshotHash: hash, snapshotFormatVersion: row.format, payload: row.payload },
    );
  },
  listSnapshots: () => Promise.resolve([]),
  stampExecution: (stamp) => Promise.resolve({ isStamped: true, latest: stamp.build }),
  executionBuild: () => Promise.resolve(undefined),
  strandedRoots: () => Promise.resolve({ items: [] }),
  restingCounts: () => Promise.resolve([]),
  sweepSnapshots: () => Promise.resolve(0),
  forgetExecutionBuilds: () => Promise.resolve(0),
});

const own = async (registers = true): Promise<OwnBuild> => {
  const built = new OwnBuild({
    application: "shop",
    instanceId: "pod-1",
    buildId: "mine",
    snapshot: MINE,
    snapshotHash: "h-mine",
    records: store(),
    clock,
    log: {
      info: () => undefined,
      warn: (code, text) => {
        warned.push(code);
        warnedText.push(text);
      },
      error: () => undefined,
    },
    onNewerFormat: () => {
      newer += 1;
    },
    registers,
  });
  await built.register({});
  return built;
};

const stored = (value: ResumeSnapshot): { format: number; payload: string } => ({
  format: SNAPSHOT_FORMAT_VERSION,
  payload: JSON.stringify(value),
});

const current = async (build: OwnBuild) => {
  const eligibility = eligibilityOf(build);
  if (eligibility === undefined) throw new Error("a build has an eligibility");
  return eligibility();
};

/** The entries of the children of trees nothing pins (#1665). */
const unpinned = ({ entries }: ChildClaimEligibility) =>
  entries.filter(({ entryKey }) => !entryKey.includes("@"));

describe("what a build may claim of the child queue", () => {
  it("is none for an instance with no build of its own: it claims as before", () => {
    expect(eligibilityOf(undefined)).toBeUndefined();
  });

  it("has the build's own launches, with its rank now, for the snapshot it runs", async () => {
    builds = [listing("mine", "h-mine", 4)];

    expect(await current(await own())).toEqual({
      buildSequence: 4,
      entries: [
        { snapshotHash: "h-mine", entryKey: KEY },
        { snapshotHash: "h-mine", entryKey: OWN },
        { snapshotHash: "h-mine", entryKey: `${KEY}@build:mine` },
        { snapshotHash: "h-mine", entryKey: `${OWN}@build:mine` },
      ],
    });
    expect(reads).toEqual([]);
  });

  it("adds the launches of an older snapshot its own can continue, and leaves those it cannot", async () => {
    builds = [
      listing("old", "h-old", 1),
      listing("changed", "h-changed", 2),
      listing("mine", "h-mine", 4),
    ];
    rows["h-old"] = stored(snapshot(launching()));
    rows["h-changed"] = stored(snapshot(launching("action")));

    const found = await current(await own());

    expect(unpinned(found)).toEqual([
      { snapshotHash: "h-old", entryKey: KEY },
      { snapshotHash: "h-mine", entryKey: KEY },
      { snapshotHash: "h-mine", entryKey: OWN },
    ]);
  });

  it("takes the rank the store gives now, never below the one it registered with", async () => {
    builds = [listing("mine", "h-mine", 4)];
    rank = 9;
    expect((await current(await own())).buildSequence).toBe(9);

    await clock.advance(RANK_REFRESH_EVERY);
    rank = 2;
    expect((await current(await own())).buildSequence).toBe(4);
  });

  it("reads the builds from the store once within five seconds, and again after", async () => {
    builds = [listing("mine", "h-mine", 4)];
    const eligibility = eligibilityOf(await own());
    if (eligibility === undefined) throw new Error("a build has an eligibility");

    await eligibility();
    await eligibility();
    expect(listed).toBe(1);

    builds = [listing("mine", "h-mine", 4), listing("old", "h-old", 1)];
    rows["h-old"] = stored(snapshot(launching()));
    await clock.advance(RANK_REFRESH_EVERY);
    const found = await eligibility();

    expect(listed).toBe(2);
    expect(snapshotsOf(found)).toEqual(["h-mine", "h-old"]);
  });

  it("keeps what it read until five seconds passed, not a millisecond less", async () => {
    builds = [listing("mine", "h-mine", 4)];
    const eligibility = eligibilityOf(await own());
    if (eligibility === undefined) throw new Error("a build has an eligibility");

    await eligibility();
    await clock.advance(ms(RANK_REFRESH_EVERY - 1));
    await eligibility();
    expect(listed).toBe(1);

    await clock.advance(ms(1));
    await eligibility();
    expect(listed).toBe(2);
  });

  it("reads one snapshot once, however many times the builds are listed (a snapshot is immutable)", async () => {
    builds = [listing("old", "h-old", 1), listing("mine", "h-mine", 4)];
    rows["h-old"] = stored(snapshot(launching()));
    const eligibility = eligibilityOf(await own());
    if (eligibility === undefined) throw new Error("a build has an eligibility");

    await eligibility();
    await clock.advance(RANK_REFRESH_EVERY);
    await eligibility();

    expect(reads).toEqual(["h-old"]);
  });

  it("several builds on one snapshot are one snapshot's entries, once", async () => {
    builds = [
      listing("edit-1", "h-old", 1),
      listing("edit-2", "h-old", 2),
      listing("mine", "h-mine", 4),
    ];
    rows["h-old"] = stored(snapshot(launching()));

    const found = await current(await own());

    expect(unpinned(found).filter((entry) => entry.snapshotHash === "h-old")).toHaveLength(1);
  });

  it("leaves a snapshot nobody can read out, and reads it again at the next look", async () => {
    builds = [listing("gone", "h-gone", 1), listing("mine", "h-mine", 4)];
    const eligibility = eligibilityOf(await own());
    if (eligibility === undefined) throw new Error("a build has an eligibility");

    expect(snapshotsOf(await eligibility())).toEqual(["h-mine"]);

    rows["h-gone"] = stored(snapshot(launching()));
    await clock.advance(RANK_REFRESH_EVERY);
    expect(snapshotsOf(await eligibility())).toEqual(["h-gone", "h-mine"]);
    expect(reads).toEqual(["h-gone", "h-gone"]);
  });

  it("leaves a snapshot of a newer format to a newer build: counted and warned about once", async () => {
    builds = [listing("future", "h-future", 3), listing("mine", "h-mine", 4)];
    rows["h-future"] = { format: SNAPSHOT_FORMAT_VERSION + 1, payload: "{}" };
    const eligibility = eligibilityOf(await own());
    if (eligibility === undefined) throw new Error("a build has an eligibility");

    expect(snapshotsOf(await eligibility())).toEqual(["h-mine"]);
    await clock.advance(RANK_REFRESH_EVERY);
    await eligibility();

    expect(newer).toBe(1);
    expect(warned).toEqual(["resume.newer-snapshot-format"]);
    expect(warnedText[0]).toContain("h-future");
    expect(warnedText[0]).toContain(`format ${String(SNAPSHOT_FORMAT_VERSION + 1)}`);
  });

  it("tells a snapshot of a newer format whether or not the instance counts them", async () => {
    builds = [listing("future", "h-future", 3), listing("mine", "h-mine", 4)];
    rows["h-future"] = { format: SNAPSHOT_FORMAT_VERSION + 1, payload: "{}" };
    const uncounted = new OwnBuild({
      application: "shop",
      instanceId: "pod-1",
      buildId: "mine",
      snapshot: MINE,
      snapshotHash: "h-mine",
      records: store(),
      clock,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    await uncounted.register({});

    expect(snapshotsOf(await current(uncounted))).toEqual(["h-mine"]);
  });

  it("is empty for a build that registered nothing: it may claim no child that names a build", async () => {
    builds = [listing("mine", "h-mine", 4)];

    expect(await current(await own(false))).toEqual({ buildSequence: 0, entries: [] });
    expect(listed).toBe(0);
  });
});

describe("#1665: the children of a pinned tree", () => {
  const pinsOf = async (claims: Parameters<typeof eligibilityOf>[1]) => {
    builds = [listing("mine", "h-mine", 4)];
    const eligibility = eligibilityOf(await own(), claims);
    return async () =>
      (await eligibility?.())?.entries.map(({ entryKey }) => entryKey.replace(KEY, ""));
  };

  it("are its build's own, and of each profile it knows and can build now", async () => {
    let without: readonly string[] = [];
    builds = [listing("old", "h-old", 1), listing("mine", "h-mine", 4)];
    rows["h-old"] = stored(snapshot(launching()));
    const eligibility = eligibilityOf(await own(), {
      profiles: () => Promise.resolve(["economy"]),
      builtProfiles: () => ["economy", "terse"],
      withoutProfiles: () => without,
    });
    const read = async () => {
      const found = (await eligibility?.())?.entries ?? [];
      return {
        old: found.filter(({ snapshotHash }) => snapshotHash === "h-old").map((e) => e.entryKey),
        mine: found
          .filter(({ snapshotHash }) => snapshotHash === "h-mine")
          .map(({ entryKey }) => entryKey.replace(KEY, "")),
      };
    };

    const first = await read();
    expect(first.old).toEqual([KEY, `${KEY}@profile:economy`, `${KEY}@profile:terse`]);
    expect(first.mine).toEqual([
      "",
      "!own-snapshot",
      "@profile:economy",
      "!own-snapshot@profile:economy",
      "@profile:terse",
      "!own-snapshot@profile:terse",
      "@build:mine",
      "!own-snapshot@build:mine",
      "@build:mine@profile:economy",
      "!own-snapshot@build:mine@profile:economy",
      "@build:mine@profile:terse",
      "!own-snapshot@build:mine@profile:terse",
    ]);
    // at once, not at the next read of the builds
    without = ["economy"];
    expect((await read()).mine).toEqual([
      "",
      "!own-snapshot",
      "@profile:terse",
      "!own-snapshot@profile:terse",
      "@build:mine",
      "!own-snapshot@build:mine",
      "@build:mine@profile:terse",
      "!own-snapshot@build:mine@profile:terse",
    ]);
  });

  it("are all a canary takes: never a child of the primary's tree", async () => {
    expect(await (await pinsOf({ isCanary: true }))()).toEqual([
      "@build:mine",
      "!own-snapshot@build:mine",
    ]);
  });
});
