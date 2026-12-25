/**
 * #1665 (fleet seeds 4 and 6): a tree pinned to a build is stamped by the build that runs it, never by the one that queued it — a
 * primary redeployed beside the canary is of a newer rank, and its stamp would refuse the canary its own tree. A tree with no stamp
 * is nobody's to take while it is pinned: an answer, an unpause and a cancel that meet it elsewhere move nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { ExperimentMode } from "../../src/experiments/types.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { runningOutcome } from "../../src/run/execute.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { answerOf, execute } from "../helpers/flow.js";
import { APPROVED, OfferPods, buildOf, statusOf, type Pod } from "./offer-pods.js";

let fleet = new OfferPods();
beforeEach(() => {
  fleet = new OfferPods();
});
afterEach(() => fleet.close());

/** A primary, a canary every root is sent to, and the primary deployed again: the ranks are 1, 2 and 3. */
async function redeployed(isSplit = true) {
  const before = await fleet.deploy({ prompt: "v1" }, false);
  const canary = await fleet.deploy({ prompt: "canary" }, true);
  const builds = await before.records.builds.listBuilds("offer-application");
  const [first, second] = [...builds].sort((a, b) => a.buildSequence - b.buildSequence);
  const service = experimentsOfApp(before.app)?.service;
  if (first === undefined || second === undefined || service === undefined)
    throw new Error("both builds run");
  const split = isSplit
    ? await service.create({
        ...{ name: "split", workflow: "offer-workflow", tenantScope: "*" },
        ...{ mode: ExperimentMode.BuildSplit, control: { buildId: first.buildId } },
        variants: [{ variantId: "v1", buildId: second.buildId, weightBps: 10_000 }],
      })
    : undefined;
  await before.app.close();
  const primary = await fleet.deploy({ prompt: "v1, hotfix" }, false);
  return { primary, canary, canaryBuild: second.buildId, experimentId: split?.experimentId };
}

const pausesOf = (pod: Pod, executionId: string) =>
  pod.pauses.findAllByTenantIdAndRootExecutionId("default", executionId);

/** The one question the tree asked, answered at `pod`. */
async function answered(pod: Pod, executionId: string): Promise<void> {
  const [pause, ...more] = await pausesOf(pod, executionId);
  if (pause === undefined) throw new Error("it waits for an answer");
  expect(more).toEqual([]);
  await pod.app.resume({ pauseId: pause.pauseId, decision: APPROVED });
}

const rowOf = (pod: Pod, executionId: string) =>
  pod.rootQueue.findByTenantIdAndExecutionId("default", executionId);

describe("#1665: a root queued for the canary by a primary redeployed after it", () => {
  it.each([
    ["an experiment", "primary"],
    ["an experiment", "canary"],
    ["hand", "primary"],
    ["hand", "canary"],
  ] as const)(
    "is the canary's from its first step: pinned by %s, answered at the %s, it ends on the canary's build",
    async (by, side) => {
      const { primary, canary, canaryBuild } = await redeployed(by === "an experiment");
      if (by === "hand") {
        // a queue of the application's own that pins what it is given: the row says it, no experiment does
        const enqueue = primary.rootQueue.enqueue.bind(primary.rootQueue);
        primary.rootQueue.enqueue = (root) => enqueue({ ...root, targetBuildId: canaryBuild });
      }

      const { executionId } = await primary.app.enqueue(
        primary.start,
        asFixture<never>({ item: "a coat" }),
      );
      expect((await rowOf(primary, executionId))?.targetBuildId).toBe(canaryBuild);
      await fleet.swept(2);
      await expect.poll(() => statusOf(canary, executionId)).toBe("paused");
      expect(await buildOf(canary, executionId)).toBe(canaryBuild);

      await answered({ primary, canary }[side], executionId);
      await fleet.swept(2);

      await expect.poll(() => statusOf(canary, executionId)).toBe("answered");
      expect(await buildOf(canary, executionId)).toBe(canaryBuild);
    },
  );
});

describe("#1665: a root pinned to a canary that is gone for good", () => {
  it("that nobody ran is given back by the variant's abort, runs once on control and is none of the variant's runs", async () => {
    const { primary, canary, canaryBuild, experimentId } = await redeployed();
    if (experimentId === undefined) throw new Error("a split");
    await canary.app.close();

    const { executionId } = await primary.app.enqueue(
      primary.start,
      asFixture<never>({ item: "a coat" }),
    );
    expect(await rowOf(primary, executionId)).toMatchObject({ targetBuildId: canaryBuild });
    expect(await buildOf(primary, executionId)).toBeUndefined();
    await fleet.swept(1);
    expect(await statusOf(primary, executionId)).toBe("queued");
    await fleet.swept(9);

    await expect.poll(() => statusOf(primary, executionId)).toBe("paused");
    const row = await rowOf(primary, executionId);
    expect([row?.targetBuildId, row?.experimentId, row?.variantId]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    const [record] = await primary.app.experiments.list({ limit: 1 });
    expect(record?.variants[0]?.status).toMatch(/^aborted/);
    await answered(primary, executionId);
    await expect.poll(() => statusOf(primary, executionId)).toBe("answered");
    expect(await buildOf(primary, executionId)).not.toBe(canaryBuild);
    expect(await buildOf(primary, executionId)).toBeDefined();
    expect(await primary.rootQueue.endedOfExperiment(experimentId)).toEqual([]);
  });

  it("whose worker died as it began is held, never moved by the primary, and is the canary's again when it is back", async () => {
    const { primary, canary, canaryBuild } = await redeployed();
    await canary.app.close();
    const { executionId } = await primary.app.enqueue(
      primary.start,
      asFixture<never>({ item: "a coat" }),
    );
    // what a worker leaves that dies after the record moved and before the first step: claimed, `running`, no stamp
    const row = await rowOf(primary, executionId);
    if (row?.snapshotHash === undefined) throw new Error("a queued row");
    const claimed = await primary.rootQueue.claimNextQueued({
      ...{ selfBuildId: canaryBuild, pinnedOnly: true, buildSequence: 2 },
      entries: [{ snapshotHash: row.snapshotHash, entryKey: `${row.workflow}:${row.start}` }],
    });
    expect(claimed?.executionId).toBe(executionId);
    const record = await primary.records.findByTenantIdAndRunId("default", executionId);
    if (record === undefined) throw new Error("a record");
    await primary.records.completeIfStatus(
      record.id,
      ExecutionRecordStatus.Queued,
      runningOutcome([], usd(0)),
    );

    await fleet.swept(8);

    const held = async () =>
      (await primary.app.listHeld()).items.map((one) => [one.executionId, one.reason]);
    await expect.poll(held).toEqual([[executionId, HoldReason.VariantUnavailable]]);
    expect(await buildOf(primary, executionId)).toBeUndefined();

    const back = await fleet.deploy({ prompt: "canary" }, true);
    await fleet.swept(6);

    // it had no checkpoint: there is nothing to go on with, and it ends once, on its own build
    await expect.poll(() => statusOf(back, executionId)).toBe("failed");
    expect(await buildOf(back, executionId)).toBe(canaryBuild);
    expect(await held()).toEqual([]);
    expect(await pausesOf(back, executionId)).toEqual([]);
  });
});

describe("#1665: a pinned tree with no stamp, met by an instance of another build", () => {
  /** A tree of the canary at its question, its stamp gone; and a primary of a newer rank. */
  const unstamped = async () => {
    const { primary, canary, canaryBuild } = await redeployed(false);
    const paused = await execute(canary.app, canary.start, { item: "a coat" });
    const { executionId } = paused;
    const tree = { tenantId: "default", rootExecutionId: executionId };
    await primary.records.builds.forgetExecutionBuilds([tree]);
    expect(await buildOf(primary, executionId)).toBeUndefined();
    return { primary, canary, canaryBuild, paused, executionId };
  };

  it("an answer is recorded there and taken by the canary", async () => {
    const { primary, canary, canaryBuild, paused, executionId } = await unstamped();

    const output = await primary.app.resume(answerOf(paused, APPROVED));

    expect(output.pending).toEqual([]);
    expect(await statusOf(primary, executionId)).toBe("running");
    expect(await buildOf(primary, executionId)).toBeUndefined();
    await fleet.swept(2);
    await expect.poll(() => statusOf(canary, executionId)).toBe("answered");
    expect(await buildOf(canary, executionId)).toBe(canaryBuild);
  });

  it("an unpause lifts the freeze there and moves nothing", async () => {
    const { primary, canary, canaryBuild, paused, executionId } = await unstamped();
    await canary.app.pause(paused.threadId);

    await primary.app.unpause(paused.threadId);

    await fleet.swept(2);
    expect(await statusOf(primary, executionId)).toBe("paused");
    expect([undefined, canaryBuild]).toContain(await buildOf(primary, executionId));
    await answered(primary, executionId);
    await fleet.swept(2);
    await expect.poll(() => statusOf(canary, executionId)).toBe("answered");
    expect(await buildOf(canary, executionId)).toBe(canaryBuild);
  });

  it("a cancel ends it there, once: no build takes it", async () => {
    const { primary, paused, executionId } = await unstamped();

    expect(await primary.app.cancel(paused.threadId)).toMatchObject({ cancelled: true });

    await fleet.swept(2);
    expect(await statusOf(primary, executionId)).toBe("cancelled");
    expect(await buildOf(primary, executionId)).toBeUndefined();
  });
});
