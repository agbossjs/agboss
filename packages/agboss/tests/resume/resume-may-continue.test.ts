import { beforeEach, describe, expect, it } from "vitest";
import { OwnBuild } from "../../src/app/own-build.js";
import { mayContinue, type GateRequest } from "../../src/app/resume-gate.js";
import { TurnStoreRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { ResumeDecision } from "../../src/run/resume-guard.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { createSqliteTurnStore } from "../../src/turns/index.js";
import { snapshotOf, type OfferOptions } from "./offer-builds.js";

/**
 * #1492 with ADR-0043: whether this build may continue an execution, asked without taking it (a `PollLook`'s guard):
 * the resume gate's answer to the same questions — the 0.1.1 rule where nothing can be compared, the same build, the
 * rank that never goes down, the relation at the resting node, a build that never registered — and, unlike the resume,
 * never a stamp: the execution still names the build that took it last.
 */

const APPLICATION = "offer-application";
const ROOT = "run-1";
const POINT = { workflow: "offer-workflow", node: "approve-offer-external-task" };
const VERSIONS = { workflowVersion: "1.0.0", configHash: "hash-a" };

let clock = new VirtualClock();
let records = new TurnStoreRecordRepository(createSqliteTurnStore(":memory:", () => clock.now()));

beforeEach(() => {
  clock = new VirtualClock();
  records = new TurnStoreRecordRepository(createSqliteTurnStore(":memory:", () => clock.now()));
});
const quiet: FrameworkLog = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

async function instanceOf(
  buildId: string,
  options: OfferOptions,
  instanceId: string,
  registers = true,
): Promise<OwnBuild> {
  const { snapshot, snapshotHash } = await snapshotOf(options);
  const own = new OwnBuild({
    application: APPLICATION,
    instanceId,
    buildId,
    snapshot,
    snapshotHash,
    records: records.builds,
    clock,
    log: quiet,
    registers,
  });
  if (registers) await own.register({});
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

const latestBuildOf = async (): Promise<string | undefined> =>
  (await records.builds.executionBuild("default", ROOT))?.latest.buildId;

describe("#1492 mayContinue: the resume gate's answer, no stamp", () => {
  it("without a build of its own: the same config hash may, another may not, a policy may say yes", async () => {
    const other = request({ current: { ...VERSIONS, configHash: "hash-b" } });

    expect(await mayContinue(undefined, request())).toBe(true);
    expect(await mayContinue(undefined, other)).toBe(false);
    expect(await mayContinue(undefined, { ...other, policy: () => ResumeDecision.Resume })).toBe(
      true,
    );
  });

  it("a build that never registered may continue nothing, a policy or not, and writes nothing", async () => {
    const operator = await instanceOf("build-1", {}, "pod-operator", false);

    expect(await mayContinue(operator, request({ policy: () => ResumeDecision.Resume }))).toBe(
      false,
    );
    expect(await latestBuildOf()).toBeUndefined();
  });

  it("the build that took it, and a higher one over a compatible snapshot, may; the execution still names the first", async () => {
    const first = await instanceOf("build-1", {}, "pod-1");
    await first.stamp("default", ROOT);
    const edited = await instanceOf("build-2", { prompt: "Another prompt." }, "pod-2");

    expect(await mayContinue(first, request())).toBe(true);
    expect(await mayContinue(edited, request())).toBe(true);

    expect(await latestBuildOf()).toBe("build-1");
  });

  it("a build below the rank of the one that took it last may not", async () => {
    const first = await instanceOf("build-1", {}, "pod-1");
    const second = await instanceOf("build-2", { prompt: "Another prompt." }, "pod-2");
    await second.stamp("default", ROOT);

    expect(await mayContinue(first, request())).toBe(false);
    expect(await latestBuildOf()).toBe("build-2");
  });

  it("a build whose snapshot cannot read what the execution rests at may not; one that can, may", async () => {
    const first = await instanceOf("build-1", {}, "pod-1");
    await first.stamp("default", ROOT);
    const narrower = await instanceOf("build-2", { reasonRequired: true }, "pod-2");
    const wider = await instanceOf("build-3", { extraRoute: true }, "pod-3");

    expect(await mayContinue(narrower, request())).toBe(false);
    expect(await mayContinue(wider, request())).toBe(true);
    expect(await latestBuildOf()).toBe("build-1");
  });

  it("a failure that is no refusal is not swallowed", async () => {
    const first = await instanceOf("build-1", {}, "pod-1");
    await first.stamp("default", ROOT);
    const second = await instanceOf("build-2", { extraRoute: true }, "pod-2");

    await expect(
      mayContinue(
        second,
        request({
          point: () => Promise.reject(new Error("the store is down")),
        }),
      ),
    ).rejects.toThrow("the store is down");
  });
});
