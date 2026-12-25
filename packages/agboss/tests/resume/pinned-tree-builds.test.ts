/**
 * #1665 (review B5, M6): a tree stays on the build it is pinned to. A person may answer it at any instance; only an instance of its
 * build moves it, whatever the ranks are; with none left it is held with a reason, and lifted when one is back.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { ExperimentMode } from "../../src/experiments/types.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { minutes } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { answerOf, execute } from "../helpers/flow.js";
import { APPROVED, OfferPods, buildOf, statusOf, type Pod } from "./offer-pods.js";

let fleet = new OfferPods();
beforeEach(() => {
  fleet = new OfferPods();
});
afterEach(() => fleet.close());
const deploy = (...given: Parameters<OfferPods["deploy"]>) => fleet.deploy(...given);
const swept = (count: number) => fleet.swept(count);

describe("#1665: a tree of a canary", () => {
  it.each([
    ["deployed after the primary", ["primary", "canary"]],
    ["older than a primary redeployed beside it", ["canary", "primary"]],
  ] as const)("%s: answered at the primary, moved by the canary", async (_name, order) => {
    const pods: Partial<Record<"primary" | "canary", Pod>> = {};
    for (const name of order) pods[name] = await deploy({ prompt: name }, name === "canary");
    const { primary, canary } = pods;
    if (primary === undefined || canary === undefined) throw new Error("both are deployed");
    const paused = await execute(canary.app, canary.start, { item: "a coat" });
    const build = await buildOf(canary, paused.executionId);

    const answered = await primary.app.resume(answerOf(paused, APPROVED));
    expect(answered.pending).toEqual([]);
    expect(await buildOf(canary, paused.executionId)).toBe(build);
    await swept(2);

    await expect.poll(() => statusOf(canary, paused.executionId)).toBe("answered");
    expect(await buildOf(canary, paused.executionId)).toBe(build);
  });

  it.each([
    ["an older one", ["primary", "canary"]],
    ["a newer one", ["canary", "primary"]],
  ] as const)(
    "leaves a primary's tree to it, %s: the answer is recorded at the canary, the primary moves on",
    async (_name, order) => {
      const pods: Partial<Record<"primary" | "canary", Pod>> = {};
      for (const name of order) pods[name] = await deploy({ prompt: name }, name === "canary");
      const { primary, canary } = pods;
      if (primary === undefined || canary === undefined) throw new Error("both are deployed");
      const paused = await execute(primary.app, primary.start, { item: "a coat" });
      const build = await buildOf(primary, paused.executionId);

      const answered = await canary.app.resume(answerOf(paused, APPROVED));
      expect(answered.pending).toEqual([]);
      expect(await buildOf(primary, paused.executionId)).toBe(build);
      await swept(2);

      await expect.poll(() => statusOf(primary, paused.executionId)).toBe("answered");
      expect(await buildOf(primary, paused.executionId)).toBe(build);
    },
  );

  it("does not keep its build's other trees from being held: a rollback left them to the primary, which cannot go on with them", async () => {
    const primary = await deploy({ prompt: "v1" }, false);
    const before = await deploy({ prompt: "v2" }, false);
    const left = await execute(before.app, before.start, { item: "a coat" });
    await before.app.close();
    const canary = await deploy({ prompt: "v2" }, true);
    const pinned = await execute(canary.app, canary.start, { item: "a hat" });
    expect(await buildOf(canary, pinned.executionId)).toBe(await buildOf(canary, left.executionId));

    for (let minute = 0; minute < 3; minute += 1) await fleet.clock.advance(minutes(1));

    // the canary goes on with its own tree: that one is not held
    await expect
      .poll(async () =>
        (await primary.app.listHeld()).items.map((one) => [one.executionId, one.reason]),
      )
      .toEqual([[left.executionId, HoldReason.NoCompatibleBuild]]);
  });

  it("whose build is gone is held with a reason, never moved by the primary, and goes on when it is back", async () => {
    const canary = await deploy({ prompt: "candidate" }, true);
    const paused = await execute(canary.app, canary.start, { item: "a coat" });
    const build = await buildOf(canary, paused.executionId);
    await canary.app.close();
    const primary = await deploy({ prompt: "control, hotfix" }, false);

    await primary.app.resume(answerOf(paused, APPROVED));
    await swept(1);
    expect((await primary.app.listHeld()).items).toEqual([]);
    for (let minute = 0; minute < 3; minute += 1) await fleet.clock.advance(minutes(1));

    await expect
      .poll(async () => (await primary.app.listHeld()).items.map((one) => one.reason))
      .toEqual([HoldReason.VariantUnavailable]);
    expect(await buildOf(primary, paused.executionId)).toBe(build);

    const back = await deploy({ prompt: "candidate" }, true);
    await swept(3);
    await expect.poll(() => statusOf(back, paused.executionId)).toBe("answered");
    expect(await buildOf(back, paused.executionId)).toBe(build);
  });
});

describe("#1665: a root queued for a variant just after its abort released the others", () => {
  it.each([
    ["is put back by the canary that claims it", true],
    ["does not wait for a canary that is gone", false],
  ])("%s, and runs on control", async (_name, isCanaryThere) => {
    const primary = await deploy({ prompt: "primary" }, false);
    const canary = await deploy({ prompt: "canary" }, true);
    const builds = await primary.records.builds.listBuilds("offer-application");
    const [first, second] = [...builds].sort((a, b) => a.buildSequence - b.buildSequence);
    const service = experimentsOfApp(primary.app)?.service;
    if (first === undefined || second === undefined || service === undefined)
      throw new Error("both builds run");
    const { experimentId } = await service.create({
      ...{ name: "split", workflow: "offer-workflow", tenantScope: "*" },
      ...{ mode: ExperimentMode.BuildSplit, control: { buildId: first.buildId } },
      variants: [{ variantId: "v1", buildId: second.buildId, weightBps: 10_000 }],
    });
    if (!isCanaryThere) await canary.app.close();
    // the root was routed; the operator's abort releases what is queued; then the root is saved
    const { rootQueue } = primary;
    const enqueue = rootQueue.enqueue.bind(rootQueue);
    const targets: unknown[] = [];
    rootQueue.enqueue = async (root) => {
      targets.push(root.targetBuildId);
      await service.abortVariant(experimentId, "v1", "operator");
      return enqueue(root);
    };

    const { executionId } = await primary.app.enqueue(
      primary.start,
      asFixture<never>({ item: "a coat" }),
    );
    await swept(4);

    expect(targets).toEqual([second.buildId]);
    await expect.poll(() => statusOf(primary, executionId)).toBe("paused");
    expect(await buildOf(primary, executionId)).toBe(first.buildId);
  });
});
