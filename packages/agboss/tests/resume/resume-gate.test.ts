import { describe, expect, it } from "vitest";
import { OwnBuild, RANK_REFRESH_EVERY } from "../../src/app/own-build.js";
import { decideResume, type GateRequest } from "../../src/app/resume-gate.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { TurnStoreRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { ResumeDecision } from "../../src/run/resume-guard.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { createSqliteTurnStore } from "../../src/turns/index.js";
import { SNAPSHOT_FORMAT_VERSION } from "../../src/resume/resume-snapshot.js";
import { snapshotOf, type OfferOptions } from "./offer-builds.js";

/**
 * #1465 who may continue an execution, unit by unit: the 0.1.1 rule where nothing can be compared, the same build, the
 * rank that never goes down (and its re-read from the store), a snapshot of a newer format or none, an unknown resting
 * point, the relation and the project's policy over it, and the stamp that follows a yes.
 */

/** A lease its holder still trusts: what a build is written under. */
const HELD = { lease: { token: 1, assertHeld: () => undefined } };

const APPLICATION = "offer-application";
const ROOT = "run-1";
const POINT = { workflow: "offer-workflow", node: "approve-offer-external-task" };
const VERSIONS = { workflowVersion: "1.0.0", configHash: "hash-a" };

interface Setup {
  readonly clock: VirtualClock;
  readonly records: TurnStoreRecordRepository;
  readonly warned: string[];
  /** The executions left to a newer build for their snapshot's format: what the metric counts. */
  readonly skipped: { count: number };
}

function setup(): Setup {
  const clock = new VirtualClock();
  const records = new TurnStoreRecordRepository(
    createSqliteTurnStore(":memory:", () => clock.now()),
  );
  return { clock, records, warned: [], skipped: { count: 0 } };
}

/** A build registered in the store, as an instance of it. */
async function instanceOf(
  at: Setup,
  buildId: string,
  options: OfferOptions,
  instanceId = "pod-1",
): Promise<OwnBuild> {
  const { snapshot, snapshotHash } = await snapshotOf(options);
  const log: FrameworkLog = {
    info: () => undefined,
    warn: (code) => {
      at.warned.push(code);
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
    onNewerFormat: () => {
      at.skipped.count += 1;
    },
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

/** The execution `first` took (and `ROOT` names it), then `decideResume` of `second`. */
async function takenBy(first: OwnBuild): Promise<void> {
  await first.stamp("default", ROOT);
}

describe("#1465 the 0.1.1 rule where nothing can be compared", () => {
  it("a build of no store: the same config hash continues, another is refused, a policy may say yes", async () => {
    await expect(decideResume(undefined, request(), HELD)).resolves.toBeUndefined();
    const other = request({ current: { ...VERSIONS, configHash: "hash-b" } });

    await expect(decideResume(undefined, other, HELD)).rejects.toBeInstanceOf(
      ExecutionError.IncompatibleResume,
    );
    await expect(
      decideResume(undefined, { ...other, policy: () => ResumeDecision.Resume }, HELD),
    ).resolves.toBeUndefined();
  });

  it("an execution with no recorded build, or one of another application, is judged the 0.1.1 way too", async () => {
    const at = setup();
    const own = await instanceOf(at, "build-1", {});
    const other = request({ current: { ...VERSIONS, configHash: "hash-b" } });

    await expect(decideResume(own, other, HELD)).rejects.toBeInstanceOf(
      ExecutionError.IncompatibleResume,
    );
    await at.records.builds.stampExecution({
      tenantId: "default",
      rootExecutionId: ROOT,
      application: "another-application",
      build: { buildId: "x", snapshotHash: "y", buildSequence: 9 },
    });
    await expect(decideResume(own, other, HELD)).rejects.toBeInstanceOf(
      ExecutionError.IncompatibleResume,
    );
    await expect(decideResume(own, request(), HELD)).resolves.toBeUndefined();
  });
});

describe("#1465 a build that never registered continues nothing", () => {
  it("is refused, never judged the 0.1.1 way: the same config hash and a project policy that says yes do not help, and nothing is stamped", async () => {
    const at = setup();
    const { snapshot, snapshotHash } = await snapshotOf({});
    const read = (registers: boolean | undefined) =>
      new OwnBuild({
        application: APPLICATION,
        instanceId: "pod-operator",
        buildId: "build-1",
        snapshot,
        snapshotHash,
        records: at.records.builds,
        clock: at.clock,
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
        registers,
      });
    const yes = request({ policy: () => ResumeDecision.Resume });

    for (const own of [read(false), read(undefined)]) {
      const refused = await decideResume(own, yes, HELD).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(ExecutionError.IncompatibleResume);
      expect(refused).toMatchObject({
        problems: [expect.stringContaining("[resume.build-unregistered]")],
      });
    }
    expect(await at.records.builds.executionBuild("default", ROOT)).toBeUndefined();
  });
});

describe("#1465 the same build, the same snapshot, a compatible one", () => {
  it("the build that took the execution last continues it; so does an edited one, which stamps its own identity", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await takenBy(first);
    const edited = await instanceOf(at, "build-2", { prompt: "Another prompt." }, "pod-2");

    await expect(decideResume(first, request(), HELD)).resolves.toBeUndefined();
    await expect(decideResume(edited, request(), HELD)).resolves.toBeUndefined();

    expect((await at.records.builds.executionBuild("default", ROOT))?.latest).toMatchObject({
      buildId: "build-2",
      buildSequence: 2,
    });
  });

  it("another snapshot is read from the store and the relation decides: a graph that still reads the checkpoint continues", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await takenBy(first);
    const wider = await instanceOf(at, "build-2", { extraRoute: true }, "pod-2");

    await expect(decideResume(wider, request(), HELD)).resolves.toBeUndefined();
    expect((await at.records.builds.executionBuild("default", ROOT))?.latest.buildId).toBe(
      "build-2",
    );
  });
});

describe("#1465 the rank never goes down", () => {
  it("a build below the rank of the one that took the execution is refused, naming the rank and the way back", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    const second = await instanceOf(at, "build-2", { prompt: "Another prompt." }, "pod-2");
    await takenBy(second);

    const refused = decideResume(first, request(), HELD);

    await expect(refused).rejects.toThrow(
      /\[resume\.older-build\].*rank 2.*this build is 1.*agboss snapshots activate/,
    );
    expect((await at.records.builds.executionBuild("default", ROOT))?.latest.buildId).toBe(
      "build-2",
    );
  });

  it("the rank is re-read from the store before refusing, at most every few seconds: a rollback shows at once, then waits", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    const second = await instanceOf(at, "build-2", { prompt: "Another prompt." }, "pod-2");
    await takenBy(second);
    await expect(decideResume(first, request(), HELD)).rejects.toThrow(/older-build/);

    await at.records.builds.activateBuild(APPLICATION, "build-1");
    // within the refresh window the cached rank still refuses
    await expect(decideResume(first, request(), HELD)).rejects.toThrow(/older-build/);
    await at.clock.advance(RANK_REFRESH_EVERY);

    await expect(decideResume(first, request(), HELD)).resolves.toBeUndefined();
    expect((await at.records.builds.executionBuild("default", ROOT))?.latest).toMatchObject({
      buildId: "build-1",
      buildSequence: 3,
    });
  });
});

describe("#1465 what cannot be read fails closed", () => {
  it("a snapshot of a newer format is left to a newer build, told once per minute, never guessed", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await takenBy(first);
    const edited = await instanceOf(at, "build-2", { extraRoute: true }, "pod-2");
    await at.records.builds.registerBuild({
      application: APPLICATION,
      buildId: "build-future",
      snapshotHash: "future",
      snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION + 1,
      payload: "{}",
      workflowConfigs: {},
    });
    await at.records.builds.stampExecution({
      tenantId: "default",
      rootExecutionId: ROOT,
      application: APPLICATION,
      build: { buildId: "build-future", snapshotHash: "future", buildSequence: 1 },
    });

    await expect(decideResume(edited, request(), HELD)).rejects.toThrow(
      /\[resume\.newer-snapshot-format\]/,
    );
    await expect(decideResume(edited, request(), HELD)).rejects.toThrow(/newer-snapshot-format/);

    expect(at.warned).toEqual(["resume.newer-snapshot-format"]);
    // the log is throttled, the count is not: every execution left to the newer build is one
    expect(at.skipped.count).toBe(2);
    await at.clock.advance("60s");
    await expect(decideResume(edited, request(), HELD)).rejects.toThrow(/newer-snapshot-format/);
    expect(at.warned).toEqual(["resume.newer-snapshot-format", "resume.newer-snapshot-format"]);
    expect(at.skipped.count).toBe(3);
  });

  it("a snapshot that is gone, or damaged, is refused as missing; a resting point nobody can read is refused as unknown", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await takenBy(first);
    const edited = await instanceOf(at, "build-2", { extraRoute: true }, "pod-2");
    await expect(
      decideResume(edited, request({ point: () => Promise.resolve(undefined) }), HELD),
    ).rejects.toThrow(/\[resume\.node-unknown\]/);
    await at.records.builds.registerBuild({
      application: APPLICATION,
      buildId: "build-damaged",
      snapshotHash: "damaged",
      snapshotFormatVersion: 2,
      payload: "not json",
      workflowConfigs: {},
    });
    await at.records.builds.stampExecution({
      tenantId: "default",
      rootExecutionId: ROOT,
      application: APPLICATION,
      build: { buildId: "build-damaged", snapshotHash: "damaged", buildSequence: 2 },
    });
    await at.records.builds.stampExecution({
      tenantId: "default",
      rootExecutionId: "run-2",
      application: APPLICATION,
      build: { buildId: "build-gone", snapshotHash: "gone", buildSequence: 1 },
    });

    await expect(decideResume(edited, request(), HELD)).rejects.toThrow(
      /\[resume\.snapshot-missing\]/,
    );
    await expect(decideResume(edited, request({ rootExecutionId: "run-2" }), HELD)).rejects.toThrow(
      /\[resume\.snapshot-missing\]/,
    );
  });
});

describe("#1465 the project's policy over what the relation refuses", () => {
  it("is asked with the problems; 'resume' continues and stamps, 'reject' refuses with the same problems", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await takenBy(first);
    const breaking = await instanceOf(at, "build-2", { reasonRequired: true }, "pod-2");
    const asked: (readonly string[] | undefined)[] = [];
    const policy =
      (decision: ResumeDecision) => (resume: { readonly problems?: readonly string[] }) => {
        asked.push(resume.problems);
        return decision;
      };

    await expect(
      decideResume(breaking, request({ policy: policy(ResumeDecision.Reject) }), HELD),
    ).rejects.toThrow(/\[resume\.incompatible-answer\].*reason/);
    expect((await at.records.builds.executionBuild("default", ROOT))?.latest.buildId).toBe(
      "build-1",
    );
    await expect(
      decideResume(breaking, request({ policy: policy(ResumeDecision.Resume) }), HELD),
    ).resolves.toBeUndefined();

    expect((await at.records.builds.executionBuild("default", ROOT))?.latest.buildId).toBe(
      "build-2",
    );
    expect(asked).toHaveLength(2);
    expect(asked[0]?.[0]).toMatch(/^\[resume\.incompatible-answer\] approve-offer-external-task:/);
  });
});

describe("#1465 the stamp is the decision: two builds racing for one execution", () => {
  it("a build that passed the rank check before a higher one stamped is refused by its own stamp, and the higher identity stays", async () => {
    const at = setup();
    const first = await instanceOf(at, "build-1", {});
    await takenBy(first);
    const lower = await instanceOf(at, "build-2", { prompt: "Two." }, "pod-2");
    const higher = await instanceOf(at, "build-3", { prompt: "Three." }, "pod-3");
    const store = at.records.builds;
    // the higher build takes the execution in the window between the lower one's check and its stamp
    const racing = {
      ...store,
      stampExecution: async (stamp: Parameters<typeof store.stampExecution>[0]) => {
        await higher.stamp("default", ROOT);
        return store.stampExecution(stamp);
      },
    };
    const raced = new OwnBuild({ ...lower.sources, records: racing });
    await raced.register({});

    await expect(decideResume(raced, request(), HELD)).rejects.toThrow(
      /\[resume\.older-build\].*rank 3/,
    );

    expect((await store.executionBuild("default", ROOT))?.latest.buildId).toBe("build-3");
  });
});
