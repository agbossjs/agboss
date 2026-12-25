import { asFixture } from "../helpers/as-fixture.js";
import type { StartedBuild } from "../../src/manifest/build-status.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildDepsOf } from "../../src/app/build-deps.js";
import { OwnBuild, RANK_REFRESH_EVERY, UNREGISTERED_BUILD } from "../../src/app/own-build.js";
import {
  DEFAULT_HEARTBEAT_INTERVAL as HEARTBEAT_EVERY,
  DEFAULT_LIVENESS_TTL as LIVENESS_TTL,
} from "../../src/application/deployment.js";
import { deploymentOf } from "../../src/application/deployment.js";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../src/app/dry-run-scope.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { ApplicationStoppingError } from "../../src/core/errors.js";
import { SNAPSHOT_FORMAT_VERSION, type ResumeSnapshot } from "../../src/resume/resume-snapshot.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { BuildBeat, BuildStamp, BuildStore } from "../../src/turns/index.js";
import { ms, seconds } from "../../src/units/index.js";

/** #1465: what an instance knows of its own build — its rank, its beat, the snapshots it reads, what it stamps. */

const SNAPSHOT: ResumeSnapshot = {
  snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
  application: "shop",
  workflows: {},
};

let clock: VirtualClock;
let beats: BuildBeat[];
let retired: [string, string][];
let stamps: BuildStamp[];
let reads: string[];
let rankOnBeat: number;
let rankStored: number | undefined;
let rankReads: number;
let rows: Record<string, { format: number; payload: string }>;
let registrations: unknown[];
let ensured: string[];

beforeEach(() => {
  clock = new VirtualClock();
  beats = [];
  retired = [];
  stamps = [];
  reads = [];
  rankOnBeat = 3;
  rankStored = undefined;
  rankReads = 0;
  rows = {};
  registrations = [];
  ensured = [];
});

const DRIFT = [{ workflow: "desk-workflow", version: "1.0.0", configHash: "d".repeat(64) }];

const store = (): BuildStore => ({
  registerBuild: (registration) => {
    registrations.push(registration.workflowConfigs);
    rows[registration.snapshotHash] = {
      format: registration.snapshotFormatVersion,
      payload: registration.payload,
    };
    return Promise.resolve({
      buildId: "b-1",
      snapshotHash: "h-1",
      buildSequence: 3,
      isNew: true,
      drift: DRIFT,
    });
  },
  ensureSnapshot: ({ snapshotHash, snapshotFormatVersion: format, payload }) => {
    ensured.push(snapshotHash);
    rows[snapshotHash] ??= { format, payload };
    return Promise.resolve();
  },
  activateBuild: () => Promise.resolve(undefined),
  listBuilds: () => Promise.resolve([]),
  heartbeatBuild: (beat) => {
    beats.push(beat);
    return Promise.resolve(rankOnBeat);
  },
  retireInstance: (application, instance) => {
    retired.push([application, instance]);
    return Promise.resolve();
  },
  buildSequenceOf: () => {
    rankReads += 1;
    return Promise.resolve(rankStored);
  },
  liveBuilds: () => Promise.resolve([]),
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
  stampExecution: (stamp) => {
    stamps.push(stamp);
    return Promise.resolve({ isStamped: true, latest: stamp.build });
  },
  executionBuild: () => Promise.resolve(undefined),
  strandedRoots: () => Promise.resolve({ items: [] }),
  restingCounts: () => Promise.resolve([]),
  sweepSnapshots: () => Promise.resolve(0),
  forgetExecutionBuilds: () => Promise.resolve(0),
});

const build = (unattestedReason?: string, isLeaseProven?: boolean): OwnBuild =>
  new OwnBuild({
    application: "shop",
    instanceId: "pod-1",
    buildId: "b-1",
    snapshot: SNAPSHOT,
    snapshotHash: "h-1",
    unattestedReason,
    isLeaseProven,
    records: store(),
    clock,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });

describe("an instance that is an operator's read of the store", () => {
  it("registers nothing, so it has no rank, beats nothing and stamps nothing", async () => {
    const own = new OwnBuild({
      application: "shop",
      instanceId: "pod-operator",
      buildId: "b-1",
      snapshot: SNAPSHOT,
      snapshotHash: "h-1",
      records: store(),
      clock,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      registers: false,
    });

    expect(await own.register({})).toEqual([]);
    await own.beat(true);

    expect(own.ref).toBeUndefined();
    expect(own.isReadOnly).toBe(true);
    expect(beats).toEqual([]);
    await expect(own.stamp("t", "r")).rejects.toBeInstanceOf(ApplicationStoppingError);
    await expect(own.stamp("t", "r")).rejects.toThrow(UNREGISTERED_BUILD);
  });
});

describe("an instance's own build", () => {
  it("has no rank before it registers, beats nothing, stamps nothing and refreshes to rank 0", async () => {
    const own = build();

    await own.beat(true);
    expect(own.ref).toBeUndefined();
    expect(beats).toEqual([]);
    expect(own.isReadOnly).toBe(false);
    await expect(own.stamp("t", "r")).rejects.toBeInstanceOf(ApplicationStoppingError);
    expect(await own.refreshedRank(true)).toBe(0);
    expect(rankReads).toBe(0);
    await own.retire();
    expect(retired).toEqual([]);
  });

  it("registers: its ref names the registered build and a beat is forced", async () => {
    const own = build();

    await own.register({});

    expect(own.ref).toEqual({ buildId: "b-1", snapshotHash: "h-1", buildSequence: 3 });
    expect(beats).toEqual([
      {
        application: "shop",
        instanceId: "pod-1",
        buildId: "b-1",
        snapshotHash: "h-1",
        at: clock.now().getTime(),
        isWorker: true,
        isCanary: false,
        unavailableProfiles: [],
      },
    ]);
    expect(own.snapshot).toBe(SNAPSHOT);
    expect(own.application).toBe("shop");
  });

  it("registers again: the beat is forced inside the interval", async () => {
    const own = build();

    await own.register({});
    await own.register({});

    expect(beats).toHaveLength(2);
  });

  it("a rank the store does not know, or a lower one, changes nothing; a beat or a read alike", async () => {
    const own = build();
    await own.register({});

    rankStored = undefined;
    expect(await own.refreshedRank(true)).toBe(3);
    rankStored = 1;
    expect(await own.refreshedRank(true)).toBe(3);
    rankOnBeat = asFixture<number>(undefined);
    await own.beat(true);
    expect(own.ref?.buildSequence).toBe(3);
  });

  it("beats when due: not before the interval, at it, and not after a retirement", async () => {
    const own = build();
    await own.register({});

    await own.beat();
    await clock.advance("29999ms");
    await own.beat();
    expect(beats).toHaveLength(1);

    await clock.advance("1ms");
    await own.beat();
    expect(beats).toHaveLength(2);

    await own.beat(true);
    expect(beats).toHaveLength(3);

    await own.retire();
    await own.beat(true);
    expect(beats).toHaveLength(3);
  });

  it("takes the rank a beat brings only when it is higher", async () => {
    const own = build();
    await own.register({});

    rankOnBeat = 3;
    await own.beat(true);
    expect(own.ref?.buildSequence).toBe(3);
    rankOnBeat = 2;
    await own.beat(true);
    expect(own.ref?.buildSequence).toBe(3);
    rankOnBeat = 9;
    await own.beat(true);
    expect(own.ref?.buildSequence).toBe(9);
    expect(own.ref?.buildId).toBe("b-1");
  });

  it("retires once: its liveness row goes", async () => {
    const own = build();
    await own.register({});

    await own.retire();
    await own.retire();

    expect(retired).toEqual([["shop", "pod-1"]]);
  });

  it("re-reads its rank at most every few seconds, at once when forced, and never lowers it", async () => {
    const own = build();
    await own.register({});
    rankStored = 8;

    expect(await own.refreshedRank()).toBe(8);
    expect(rankReads).toBe(1);
    rankStored = 12;
    await clock.advance("4999ms");
    expect(await own.refreshedRank()).toBe(8);
    expect(rankReads).toBe(1);
    await clock.advance("1ms");
    expect(await own.refreshedRank()).toBe(12);
    expect(rankReads).toBe(2);
    rankStored = 20;
    expect(await own.refreshedRank(true)).toBe(20);
    rankStored = 5;
    expect(await own.refreshedRank(true)).toBe(20);
    rankStored = undefined;
    expect(await own.refreshedRank(true)).toBe(20);
  });

  it("is alive for the liveness window after its last beat", () => {
    expect(build().aliveSince()).toBe(clock.now().getTime() - LIVENESS_TTL);
    expect(LIVENESS_TTL).toBe(seconds(150));
  });

  it("beats and judges liveness by the deployment the application sets, not the defaults", async () => {
    const own = new OwnBuild({
      application: "shop",
      instanceId: "pod-1",
      buildId: "b-1",
      snapshot: SNAPSHOT,
      snapshotHash: "h-1",
      records: store(),
      deployment: deploymentOf({ heartbeatInterval: seconds(5), livenessTtl: seconds(20) }),
      clock,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    await own.register({});
    beats.length = 0;

    await clock.advance(seconds(4));
    await own.beat();
    expect(beats).toHaveLength(0);
    await clock.advance(seconds(1));
    await own.beat();
    expect(beats).toHaveLength(1);
    expect(own.aliveSince()).toBe(clock.now().getTime() - seconds(20));
  });

  it("registers the workflows' config hashes and tells the drift the store reports", async () => {
    const own = build();
    const configs = { "desk-workflow": { version: "1.0.0", configHash: "c".repeat(64) } };

    const drift = await own.register(configs);

    expect(registrations).toEqual([configs]);
    expect(drift).toEqual(DRIFT);
  });

  it("stamps the executions it takes with its ref and why it is unattested", async () => {
    const own = build("no manifest");
    await own.register({});

    const outcome = await own.stamp("t1", "r1");

    expect(outcome).toEqual({ isStamped: true, latest: own.ref });
    expect(stamps).toEqual([
      {
        tenantId: "t1",
        rootExecutionId: "r1",
        application: "shop",
        build: own.ref,
        unattestedReason: "no manifest",
      },
    ]);
  });

  it("#1614: with the leases beside the records a stamp under a lease carries its token, and one without a lease none", async () => {
    const own = build(undefined, true);
    await own.register({});

    await own.stamp("t1", "r1", { token: 7 });
    await own.stamp("t1", "r2");

    expect(stamps.map((one) => [one.rootExecutionId, one.leaseToken])).toEqual([
      ["r1", 7],
      ["r2", undefined],
    ]);
  });

  it("#1614: with the leases on another database the store has no row to check, so it is given no token", async () => {
    const own = build();
    await own.register({});

    await own.stamp("t1", "r1", { token: 7 });

    expect(stamps.map((one) => one.leaseToken)).toEqual([undefined]);
  });

  it("#1614: under a yielded lease, which has no token to prove, nothing is stamped: a hand-over", async () => {
    const own = build();
    await own.register({});

    await expect(own.stamp("t1", "r1", { token: undefined })).rejects.toBeInstanceOf(
      ExecutionLeaseLostError,
    );

    expect(stamps).toEqual([]);
  });

  it("#1620 AC1: in a dry run it takes the execution for its build and stamps nothing in the store", async () => {
    const own = build("no manifest");
    await own.register({});

    const outcome = await inDryRun(
      new DryRunScope({}, resolvedDryRun(true), undefined, () => new Date(0)),
      () => own.stamp("t1", "r1"),
    );

    expect(outcome).toEqual({ isStamped: true, latest: own.ref });
    expect(stamps).toEqual([]);
  });

  it("reads a snapshot of the store once, and reads what it cannot as a missing one", async () => {
    const own = build();
    rows.good = { format: SNAPSHOT_FORMAT_VERSION, payload: JSON.stringify(SNAPSHOT) };
    rows.newer = { format: SNAPSHOT_FORMAT_VERSION + 1, payload: "{}" };
    rows.broken = { format: SNAPSHOT_FORMAT_VERSION, payload: "{" };
    rows.notsnapshot = { format: SNAPSHOT_FORMAT_VERSION, payload: "[]" };
    rows.futureInside = {
      format: SNAPSHOT_FORMAT_VERSION,
      payload: JSON.stringify({ ...SNAPSHOT, snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION + 1 }),
    };

    expect(await own.oldSnapshot("good")).toEqual({ kind: "snapshot", snapshot: SNAPSHOT });
    expect(await own.oldSnapshot("good")).toEqual({ kind: "snapshot", snapshot: SNAPSHOT });
    expect(reads).toEqual(["good"]);
    expect(await own.oldSnapshot("newer")).toEqual({
      kind: "newer-format",
      format: SNAPSHOT_FORMAT_VERSION + 1,
    });
    expect(await own.oldSnapshot("broken")).toEqual({ kind: "missing" });
    expect(await own.oldSnapshot("notsnapshot")).toEqual({ kind: "missing" });
    expect(await own.oldSnapshot("futureInside")).toEqual({ kind: "missing" });
    expect(await own.oldSnapshot("nobody")).toEqual({ kind: "missing" });
    await own.oldSnapshot("nobody");
    expect(reads.filter((hash) => hash === "nobody")).toHaveLength(2);
    await own.oldSnapshot("newer");
    await own.oldSnapshot("broken");
    expect(reads.filter((hash) => hash === "broken")).toHaveLength(1);
  });

  it("is named in the deps of a workflow only when it has one", async () => {
    const own = build();

    expect(buildDepsOf({})).toStrictEqual({});
    expect(buildDepsOf({ build: undefined, ownBuild: undefined })).toStrictEqual({});
    expect(buildDepsOf({ ownBuild: own })).toEqual({ buildStamp: own });
    const started = asFixture<StartedBuild>({ manifestHash: "m" });
    expect(buildDepsOf({ build: started })).toEqual({ build: started });
    expect(buildDepsOf({ build: started, ownBuild: own })).toEqual({
      build: started,
      buildStamp: own,
    });
  });
});

describe("the snapshot of a build that a sweep may have removed", () => {
  /** A registered build whose snapshot is stored, with what its start saved forgotten. */
  const started = async (): Promise<OwnBuild> => {
    const own = build();
    await own.register({ desk: { version: "1.0.0", configHash: "c" } });
    ensured.length = 0;
    return own;
  };
  const HALF = deploymentOf(undefined).livenessTtl / 2;

  it("a start beats, then saves a snapshot that went between the two", async () => {
    const own = build();
    const beat = own.records.heartbeatBuild;
    let registered: typeof rows = {};
    vi.spyOn(own.records, "heartbeatBuild").mockImplementationOnce((made) => {
      registered = rows;
      rows = {};
      return beat(made);
    });

    await own.register({});

    expect(Object.keys(registered)).toEqual(["h-1"]);
    expect(rows).toEqual(registered);
    expect(registrations).toHaveLength(1);
  });

  it("a beat on time asks nothing; one after half the time to live has the store ensure it, without a look of its own", async () => {
    const own = await started();
    await clock.advance(ms(HALF - 1));
    await own.beat();
    expect(ensured).toEqual([]);

    await clock.advance(ms(HALF));
    await own.beat();
    expect(ensured).toEqual(["h-1"]);
    // a plain read would see a snapshot that a sweep in progress is about to remove
    expect(reads).toEqual([]);
  });

  it("a beat whose restore failed is made again at the next look, not at the next interval", async () => {
    const own = await started();
    await clock.advance(ms(HALF));
    vi.spyOn(own.records, "ensureSnapshot").mockRejectedValueOnce(new Error("the store blinked"));
    await expect(own.beat()).rejects.toThrow("the store blinked");

    await own.beat();

    expect(ensured).toEqual(["h-1"]);
  });

  it("the snapshot is written as text once, however many roots are queued", async () => {
    const written = vi.spyOn(JSON, "stringify");
    const own = await started();
    await clock.advance(ms(HALF));
    await own.keepSnapshot();
    await own.keepSnapshot();

    expect(ensured).toEqual(["h-1", "h-1"]);
    expect(written.mock.calls.filter(([value]) => value === own.snapshot)).toHaveLength(1);
    written.mockRestore();
  });

  it("keepSnapshot asks nothing while the instance is surely alive, and the store once it is not", async () => {
    const own = await started();
    await clock.advance(ms(HALF - 1));
    await own.keepSnapshot();
    expect(ensured).toEqual([]);

    await clock.advance(ms(1));
    await own.keepSnapshot();
    expect(ensured).toEqual(["h-1"]);
    expect(reads).toEqual([]);
  });

  it("keepSnapshot asks the store after a retirement, and nothing for an instance that registered no build", async () => {
    const own = await started();
    await own.retire();
    await own.keepSnapshot();
    expect(ensured).toEqual(["h-1"]);

    ensured.length = 0;
    await build().keepSnapshot();
    expect(ensured).toEqual([]);
  });
});
