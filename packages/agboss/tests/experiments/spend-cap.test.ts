/**
 * #1665: a spend cap holds or is refused. A split's is held by the experiment monitor of whichever instance has its turn, from the
 * ledger every instance writes; while none runs it, a split with a cap or a guardrail is refused. A shadow's cap needs no monitor: it
 * is the budget of its variant. A restart starts neither again.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import type { BuiltApplication } from "../../src/application/create-app.js";
import { MONITOR_LEASE } from "../../src/application/experiment-watch.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { waitOf } from "../../src/infrastructure/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { closeAll, cluster, slotsOf } from "./simulated-cluster.js";

type AnyApp = BuiltApplication["app"];

afterEach(closeAll);

const startAll = async (
  start: (instanceId: string) => Promise<AnyApp>,
  count: number,
): Promise<readonly AnyApp[]> => {
  const apps: AnyApp[] = [];
  for (let one = 1; one <= count; one += 1) apps.push(await start(`instance-${String(one)}`));
  return apps;
};

/** The instances in turn. */
const at = (apps: readonly AnyApp[], turn: number): AnyApp => {
  const app = apps[turn % apps.length];
  if (app === undefined) throw new Error("no instance runs");
  return app;
};

const experiment = (more: Partial<CreateExperimentInput>): CreateExperimentInput => ({
  ...{ name: "capped", workflow: "mirrored-workflow", tenantScope: "*" },
  ...{ mode: ExperimentMode.ShadowMirror, control: { profile: "dev" } },
  variants: [{ variantId: "one", profile: "one", weightBps: 10_000, maxSpendUsd: 0.05 }],
  ...more,
});

describe("#1665: a spend cap", () => {
  it("of a shadow stops its model calls on every instance, and after a restart", async () => {
    const { start, ask, variantCalls } = cluster();
    const [first, second] = [await start("instance-1"), await start("instance-2")];
    const { experimentId } = (await first.experiments.create(experiment({}))).experiment;

    // a shadow costs $0.02 and the cap is read before each call: the third passes $0.05, and none is asked after it
    for (let round = 0; round < 3; round += 1) {
      await ask(first);
      await ask(second);
    }
    expect(variantCalls()).toBe(3);

    await closeAll();
    const third = await start("instance-3");
    await ask(third);
    expect(variantCalls()).toBe(3);
    const report = await third.experiments.status(experimentId);
    expect(report.experiment.status).toBe("active");
  });

  it("of a shadow is no failure of its variant: the shadows it stops are shown as not compared", async () => {
    const { start, ask, database } = cluster();
    const app = await start("instance-1");
    const { experimentId } = (await app.experiments.create(experiment({}))).experiment;
    for (let round = 0; round < 6; round += 1) await ask(app);

    const rollups = new InMemoryReflectionRollupRepository(database);
    const counted = async () => {
      const buckets = await rollups.queryBuckets({ experimentId, scope: "shadow-only" });
      const sumOf = (field: "totalRuns" | "failedRuns") =>
        buckets.reduce((sum, bucket) => sum + bucket[field], 0);
      const { notCompared = [] } = await app.experiments.status(experimentId);
      return {
        failed: sumOf("failedRuns"),
        all: sumOf("totalRuns") + (notCompared[0]?.shadows ?? 0),
        why: notCompared.map((one) => [one.variantId, one.reason]),
      };
    };
    // the ones refused before they began are counted too
    await expect.poll(counted).toEqual({ failed: 0, all: 6, why: [["one", "spend_cap"]] });
  });

  it("or a guardrail of a split is refused while no instance runs the monitor, and taken once a worker does", async () => {
    const { start } = cluster();
    const [first, second] = [
      await start("instance-1", ExecutionRole.Ingress),
      await start("instance-2", ExecutionRole.Ingress),
    ];
    const mode = ExperimentMode.ProfileSplit;
    const bare = [{ variantId: "one", profile: "one", weightBps: 1_000 }];
    const refused = { code: "experiment.not-monitored" };

    for (const { experiments } of [first, second]) {
      await expect(experiments.create(experiment({ mode }))).rejects.toMatchObject(refused);
      await expect(
        experiments.create(experiment({ mode, variants: bare, guardrails: { maxHoldCount: 0 } })),
      ).rejects.toMatchObject(refused);
    }
    expect(await first.experiments.list({ limit: 10 })).toEqual([]);

    const { experiment: split, warnings } = await first.experiments.create(
      experiment({ mode, variants: bare }),
    );
    const { experimentId } = split;
    expect(warnings).toContainEqual(expect.stringContaining("no instance runs the monitor"));
    const capped = {
      addVariants: [{ variantId: "two", profile: "two", weightBps: 10, maxSpendUsd: 1 }],
    };
    await expect(second.experiments.reweight(experimentId, capped)).rejects.toMatchObject(refused);
    expect((await second.experiments.status(experimentId)).isMonitored).toBe(false);

    await start("instance-3", ExecutionRole.Worker);
    await expect
      .poll(async () => (await second.experiments.status(experimentId)).isMonitored)
      .toBe(true);
    expect((await second.experiments.reweight(experimentId, capped)).variants).toHaveLength(2);
  });
});

/** Everyone on the variant: a root of it costs two cents. */
const split = experiment({
  mode: ExperimentMode.ProfileSplit,
  variants: [{ variantId: "one", profile: "one", weightBps: 10_000, maxSpendUsd: 0.05 }],
});

describe("#1665: the spend cap of a split, held by the running monitor", () => {
  const statusOf = async (app: AnyApp, experimentId: string) =>
    (await app.experiments.status(experimentId)).experiment.variants[0]?.status;

  it.each([1, 2])(
    "stops the variant within a look, on %d instances: the roots after it run on control",
    async (instances) => {
      const { start, ask, clock, variantCalls } = cluster();
      const apps = await startAll(start, instances);
      const { experimentId } = (await at(apps, 0).experiments.create(split)).experiment;

      // two roots are under the cap, whichever instance runs them; the third is over it
      for (let round = 0; round < 2; round += 1) await ask(at(apps, round), 0);
      await clock.advance(minutes(1));
      expect(await statusOf(at(apps, 0), experimentId)).toBe("active");
      await ask(at(apps, 2), 0);
      await clock.advance(seconds(35));
      await expect.poll(() => statusOf(at(apps, 1), experimentId)).toBe("aborted-by-guardrail");

      expect(variantCalls()).toBe(3);
      await ask(at(apps, 0), 0);
      expect(variantCalls()).toBe(3);
    },
  );

  it("counts what was spent before a restart, and before nobody looked", async () => {
    const { start, ask, clock, variantCalls } = cluster();
    const first = await start("instance-1");
    const { experimentId } = (await first.experiments.create(split)).experiment;
    for (let round = 0; round < 3; round += 1) await ask(first, 0);
    await closeAll();

    const ingress = await start("instance-2", ExecutionRole.Ingress);
    await clock.advance(minutes(10));
    // nobody looks: nobody runs a root either, so nothing more is spent
    expect((await ingress.experiments.status(experimentId)).isMonitored).toBe(false);
    expect(await statusOf(ingress, experimentId)).toBe("active");

    await start("instance-3");
    await expect.poll(() => statusOf(ingress, experimentId)).toBe("aborted-by-guardrail");
    expect(variantCalls()).toBe(3);
  });

  it("is held by another instance once the slot of one that died is free", async () => {
    const { start, ask, clock, database } = cluster();
    const dead = slotsOf("dead", clock, database);
    await dead.acquire("@agboss/experiment-monitor", 1, waitOf(MONITOR_LEASE));
    const app = await start("instance-1");
    const { experimentId } = (await app.experiments.create(split)).experiment;
    for (let round = 0; round < 3; round += 1) await ask(app, 0);

    await clock.advance(seconds(60));
    expect(await statusOf(app, experimentId)).toBe("active");
    await clock.advance(seconds(65));

    await expect.poll(() => statusOf(app, experimentId)).toBe("aborted-by-guardrail");
  });
});
