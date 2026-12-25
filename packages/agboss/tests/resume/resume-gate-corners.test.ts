import { describe, expect, it } from "vitest";
import { OwnBuild } from "../../src/app/own-build.js";
import { decideResume, type GateRequest } from "../../src/app/resume-gate.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { TurnStoreRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { ResumeDecision } from "../../src/run/resume-guard.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { createSqliteTurnStore, type BuildStore } from "../../src/turns/index.js";
import { SNAPSHOT_FORMAT_VERSION } from "../../src/resume/resume-snapshot.js";
import { snapshotOf, type OfferOptions } from "./offer-builds.js";

/**
 * #1465 who may continue an execution, the corners: what the gate asks the store (and does not), the text of what it
 * refuses and logs, and the verdict it keeps per pair of snapshots and node.
 */

/** A lease its holder still trusts: what a build is written under. */
const HELD = { lease: { token: 1, assertHeld: () => undefined } };

const APPLICATION = "offer-application";
const ROOT = "run-1";
const POINT = { workflow: "offer-workflow", node: "approve-offer-external-task" };
const VERSIONS = { workflowVersion: "1.0.0", configHash: "hash-a" };

interface Logged {
  readonly code: string;
  readonly message: string;
  readonly subject: unknown;
}

function setup() {
  const clock = new VirtualClock();
  const records = new TurnStoreRecordRepository(
    createSqliteTurnStore(":memory:", () => clock.now()),
  );
  return { clock, records, warned: [] as Logged[] };
}
type Setup = ReturnType<typeof setup>;

async function instanceOf(
  at: Setup,
  buildId: string,
  options: OfferOptions,
  instanceId = "pod-1",
): Promise<OwnBuild> {
  const { snapshot, snapshotHash } = await snapshotOf(options);
  const log: FrameworkLog = {
    info: () => undefined,
    warn: (code, message, subject) => {
      at.warned.push({ code, message, subject });
    },
    error: () => undefined,
  };
  const own = new OwnBuild({
    application: APPLICATION,
    instanceId,
    buildId,
    snapshot,
    snapshotHash,
    records: at.records.builds,
    clock: at.clock,
    log,
  });
  await own.register({});
  return own;
}

const request = (over: Partial<GateRequest> = {}): GateRequest => ({
  tenantId: "default",
  rootExecutionId: ROOT,
  threadId: "thread-1",
  paused: VERSIONS,
  current: VERSIONS,
  policy: undefined,
  rootWorkflow: POINT.workflow,
  point: () => Promise.resolve(POINT),
  ...over,
});

/** `own` as the same build on a store that counts what the gate asks of it. */
function counting(own: OwnBuild, store: BuildStore) {
  const calls = { stamp: 0, rank: 0 };
  const records: BuildStore = {
    ...store,
    stampExecution: (stamp) => {
      calls.stamp += 1;
      return store.stampExecution(stamp);
    },
    buildSequenceOf: (application, buildId) => {
      calls.rank += 1;
      return store.buildSequenceOf(application, buildId);
    },
  };
  return { calls, own: new OwnBuild({ ...own.sources, records }) };
}

/** The execution as a build of the given rank, which no instance here runs, took it last. */
const stampedAs = (
  at: Setup,
  build: { buildId: string; snapshotHash: string; buildSequence: number },
) =>
  at.records.builds.stampExecution({
    tenantId: "default",
    rootExecutionId: ROOT,
    application: APPLICATION,
    build,
  });

function refOf(own: OwnBuild) {
  const { ref } = own;
  if (ref === undefined) throw new Error("the build is registered");
  return ref;
}

describe("#1465 what the gate asks the store", () => {
  it("the build that took the execution last continues it without a stamp or a look at its rank", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await first.stamp("default", ROOT);
    const watched = counting(first, at.records.builds);
    await watched.own.register({});
    watched.calls.stamp = 0;

    await decideResume(watched.own, request(), HELD);

    expect(watched.calls).toEqual({ stamp: 0, rank: 0 });
  });

  it("a build of the same rank as the execution's, another build, is not below it: no re-read of its rank, it continues and stamps", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await stampedAs(at, { ...refOf(first), buildId: "build-x" });
    const watched = counting(first, at.records.builds);
    await watched.own.register({});
    watched.calls.stamp = 0;

    await decideResume(watched.own, request(), HELD);

    expect(watched.calls).toEqual({ stamp: 1, rank: 0 });
    expect((await at.records.builds.executionBuild("default", ROOT))?.latest.buildId).toBe(
      "build-1",
    );
  });

  it("#1614: without a lease nothing is written, and a lease that is no longer trusted refuses the write", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    const second = await instanceOf(at, "build-2", {}, "pod-2");
    await first.stamp("default", ROOT);
    const latest = async () =>
      (await at.records.builds.executionBuild("default", ROOT))?.latest.buildId;

    await decideResume(second, request(), { stamps: false });
    const afterCheck = await latest();
    const lost = new Error("the lease ran out while the process stalled");
    const stalled = decideResume(second, request(), {
      lease: {
        token: 1,
        assertHeld: () => {
          throw lost;
        },
      },
    });

    await expect(stalled).rejects.toBe(lost);
    expect(afterCheck).toBe("build-1");
    expect(await latest()).toBe("build-1");
  });

  it("a build of a higher rank than the execution's does not re-read its rank either", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    const second = await instanceOf(at, "build-2", {}, "pod-2");
    await first.stamp("default", ROOT);
    const watched = counting(second, at.records.builds);
    await watched.own.register({});

    await decideResume(watched.own, request(), HELD);

    expect(watched.calls.rank).toBe(0);
    expect((await at.records.builds.executionBuild("default", ROOT))?.latest.buildId).toBe(
      "build-2",
    );
  });

  it("a build whose re-read rank reaches the execution's is not below it", async () => {
    const at = setup();
    const only = await instanceOf(at, "build-1", {});
    await stampedAs(at, { ...refOf(only), buildId: "build-x", buildSequence: 2 });
    await at.records.builds.activateBuild(APPLICATION, "build-1");
    await at.clock.advance("5s");

    await expect(decideResume(only, request(), HELD)).resolves.toBeUndefined();
    expect((await at.records.builds.executionBuild("default", ROOT))?.latest).toMatchObject({
      buildId: "build-1",
      buildSequence: 2,
    });
  });

  it("another build on the very same snapshot needs no relation: the resting point is not asked", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await first.stamp("default", ROOT);
    const same = await instanceOf(at, "build-2", {}, "pod-2");
    let asked = 0;

    await decideResume(
      same,
      request({
        point: () => {
          asked += 1;
          return Promise.resolve(POINT);
        },
      }),
      HELD,
    );

    expect(asked).toBe(0);
    expect((await at.records.builds.executionBuild("default", ROOT))?.latest.buildId).toBe(
      "build-2",
    );
  });
});

describe("#1465 the text of what the gate refuses and tells", () => {
  async function leftBehindBy(snapshotHash: string, format: number, payload = "{}") {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await first.stamp("default", ROOT);
    const edited = await instanceOf(at, "build-2", { extraRoute: true }, "pod-2");
    await at.records.builds.registerBuild({
      application: APPLICATION,
      buildId: "build-other",
      snapshotHash,
      snapshotFormatVersion: format,
      payload,
      workflowConfigs: {},
    });
    await at.records.builds.stampExecution({
      tenantId: "default",
      rootExecutionId: ROOT,
      application: APPLICATION,
      build: { buildId: "build-other", snapshotHash, buildSequence: 1 },
    });
    return { at, edited };
  }

  it("a newer snapshot format is refused naming the format, and logged naming the execution and its tenant", async () => {
    const { at, edited } = await leftBehindBy("future", SNAPSHOT_FORMAT_VERSION + 1);

    await expect(decideResume(edited, request(), HELD)).rejects.toThrow(
      `[resume.newer-snapshot-format] snapshot format ${String(SNAPSHOT_FORMAT_VERSION + 1)} is newer than this build reads`,
    );

    expect(at.warned).toEqual([
      {
        code: "resume.newer-snapshot-format",
        message: `execution run-1 rests under a snapshot of format ${String(SNAPSHOT_FORMAT_VERSION + 1)}, newer than this build reads: it is left to a newer build`,
        subject: { executionId: ROOT, tenantId: "default" },
      },
    ]);
  });

  it("a snapshot that is not in the store is refused naming it", async () => {
    const { edited } = await leftBehindBy("damaged", SNAPSHOT_FORMAT_VERSION, "not json");

    await expect(decideResume(edited, request(), HELD)).rejects.toThrow(
      "[resume.snapshot-missing] the snapshot of the build that wrote this checkpoint is not in the store",
    );
  });

  it("a resting point that cannot be read is refused saying so", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await first.stamp("default", ROOT);
    const wider = await instanceOf(at, "build-2", { extraRoute: true }, "pod-2");

    await expect(
      decideResume(wider, request({ point: () => Promise.resolve(undefined) }), HELD),
    ).rejects.toThrow("[resume.node-unknown] where the execution rests could not be read");
  });

  it("an older build is refused saying both ranks and how to roll back", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    const second = await instanceOf(at, "build-2", { prompt: "Two." }, "pod-2");
    await second.stamp("default", ROOT);

    const refusal = decideResume(first, request(), HELD);

    await expect(refusal).rejects.toThrow(
      "[resume.older-build] a build of a higher rank took this execution last (rank 2, this build is 1): it is left to that build — run agboss snapshots activate --build <buildId> to roll back",
    );
    await expect(refusal).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
  });
});

describe("#1465 the verdict of the relation is kept per pair of snapshots and node", () => {
  /** A build whose own snapshot is read, counted. */
  async function watched(own: OwnBuild): Promise<{ own: OwnBuild; reads: () => number }> {
    let reads = 0;
    const counted = new OwnBuild(own.sources);
    Object.defineProperty(counted, "snapshot", {
      get: () => {
        reads += 1;
        return own.sources.snapshot;
      },
    });
    await counted.register({});
    return { own: counted, reads: () => reads };
  }

  async function twoBuilds(options: OfferOptions) {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await first.stamp("default", ROOT);
    await first.stamp("default", "run-2");
    await first.stamp("default", "run-3");
    const later = await instanceOf(at, "build-2", options, "pod-2");
    return { at, ...(await watched(later)) };
  }

  it("the same pair at the same node is worked out once, whatever the execution", async () => {
    const { own, reads } = await twoBuilds({ extraRoute: true });
    await decideResume(own, request(), HELD);
    const once = reads();

    await decideResume(own, request({ rootExecutionId: "run-2" }), HELD);

    expect(once).toBeGreaterThan(0);
    expect(reads()).toBe(once);
  });

  it("another node, or another root workflow, is another verdict", async () => {
    const { own, reads } = await twoBuilds({ extraRoute: true });
    await decideResume(own, request(), HELD);
    const once = reads();

    await decideResume(
      own,
      request({
        rootExecutionId: "run-2",
        point: () => Promise.resolve({ ...POINT, node: "elsewhere" }),
      }),
      HELD,
    ).catch(() => undefined);
    const again = reads();
    await decideResume(
      own,
      request({ rootExecutionId: "run-3", rootWorkflow: "another-workflow" }),
      HELD,
    ).catch(() => undefined);

    expect(again).toBeGreaterThan(once);
    expect(reads()).toBeGreaterThan(again);
  });

  it("a refusal kept is a refusal again, and the policy is asked each time", async () => {
    const { own } = await twoBuilds({ reasonRequired: true });
    let asked = 0;
    const policy = () => {
      asked += 1;
      return ResumeDecision.Reject;
    };

    await expect(decideResume(own, request({ policy }), HELD)).rejects.toThrow(
      /incompatible-answer/,
    );
    await expect(
      decideResume(own, request({ policy, rootExecutionId: "run-2" }), HELD),
    ).rejects.toThrow(/incompatible-answer/);

    expect(asked).toBe(2);
  });
});
