/** #1665 (r3 answer 11): `app.experiments`, the operator's calls over the online experiments of an application. */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import { testWith } from "../../src/testing/index.js";
import { days, minutes } from "../../src/units/index.js";
import {
  resetRan,
  VariantApplication,
  VariantStart,
} from "./fixtures/variant-app/variant.application.js";

beforeEach(resetRan);

const test = testWith(VariantApplication, { instances: [{ role: ExecutionRole.Ingress }] });
const task = { text: "find", limit: 3 } as never;

const split = (more: Partial<CreateExperimentInput> = {}): CreateExperimentInput => ({
  name: "cheaper",
  workflow: "variant-workflow",
  tenantScope: "*",
  mode: ExperimentMode.ProfileSplit,
  control: { profile: "test" },
  variants: [
    { variantId: "v1", profile: "economy", weightBps: 9_990 },
    { variantId: "v2", profile: "terse", weightBps: 0 },
  ],
  ...more,
});

describe("#1665: app.experiments", () => {
  test("create tells what to know, list and status show the experiment and what waits for its variants", async ({
    app,
    clock,
  }) => {
    const { experiment, warnings } = await app.experiments.create(split());
    const { experimentId } = experiment;
    expect(warnings).toEqual([
      expect.stringContaining("only roots queued with app.enqueue are routed"),
      expect.stringContaining("no instance runs the monitor"),
    ]);
    for (let count = 0; count < 5; count += 1) await app.enqueue(VariantStart, task);
    await clock.advance(minutes(1));

    const { queued, isStale } = await app.experiments.status(experimentId);

    expect(isStale).toBe(false);
    const ofVariant = queued.filter((one) => one.variantId === "v1");
    expect(ofVariant).toEqual([
      expect.objectContaining({ targetProfile: "economy", isShadowDryRun: false }),
    ]);
    expect(await app.experiments.list({ workflow: "variant-workflow", limit: 10 })).toEqual([
      expect.objectContaining({ experimentId, status: "active" }),
    ]);
    await clock.advance(days(14));
    expect((await app.experiments.status(experimentId)).isStale).toBe(true);
  });

  test("create names the older split that takes the roots a new one asks for", async ({
    app,
    clock,
  }) => {
    const { experiment } = await app.experiments.create(split());
    await clock.advance(minutes(1));

    const second = await app.experiments.create(split({ tenantScope: "acme" }));
    await clock.advance(minutes(1));
    const third = await app.experiments.create(split());
    const elsewhere = await app.experiments.create(split({ mode: ExperimentMode.ShadowMirror }));

    const rest = "takes every root of variant-workflow this one asks for";
    const own = expect.stringContaining(
      `experiment ${experiment.experimentId} is older and ${rest}`,
    ) as string;
    const unnamed = expect.stringContaining(
      `an older experiment of every tenant ${rest}`,
    ) as string;
    // one tenant's asker is told that every tenant's split is in the way, not which one it is
    expect(second.warnings).toContainEqual(unnamed);
    expect(second.warnings.filter((one) => one.includes(experiment.experimentId))).toEqual([]);
    expect(third.warnings).toContainEqual(own);
    expect(elsewhere.warnings).not.toContainEqual(own);
  });

  test("create of every tenant's names the older split of one tenant", async ({ app, clock }) => {
    const { experiment } = await app.experiments.create(split({ tenantScope: "acme" }));
    await clock.advance(minutes(1));

    expect((await app.experiments.create(split())).warnings).toContainEqual(
      `experiment ${experiment.experimentId} is older and takes the roots of variant-workflow of tenant acme: this one gets none of them until that one has ended`,
    );
    const other = await app.experiments.create(split({ tenantScope: "other" }));
    expect(other.warnings.filter((one) => one.includes(experiment.experimentId))).toEqual([]);
  });

  test("gate holds until the experiment decides, promotes the winner and rolls back what was aborted", async ({
    app,
  }) => {
    const { experimentId } = (await app.experiments.create(split())).experiment;
    expect(await app.experiments.gate(experimentId, "v1")).toBe("hold");

    await app.experiments.abortVariant(experimentId, "v2");
    expect(await app.experiments.gate(experimentId, "v2")).toBe("rollback");
    expect(await app.experiments.gate(experimentId, "v1")).toBe("hold");
    await app.experiments.reweight(experimentId, { weights: { v1: 100 } });
    const promoted = await app.experiments.promote(experimentId, "v1");

    expect(promoted.status).toBe("promoted");
    expect(await app.experiments.gate(experimentId, "v1")).toBe("promote");
    expect((await app.experiments.close(experimentId)).status).toBe("completed");
  });

  test("a misspelt guardrail, a rate above 1 and a negative amount are refused, and nothing is written", async ({
    app,
  }) => {
    const refused = (more: object) =>
      expect(app.experiments.create({ ...split(), ...more })).rejects;
    await refused({ guardrails: { maxErorRateDelta: 0.01 } }).toMatchObject({
      code: "experiment.invalid",
      message: expect.stringContaining("maxErorRateDelta") as string,
    });
    await refused({ guardrails: { maxErrorRateDelta: 5 } }).toMatchObject({
      code: "experiment.invalid",
      message: expect.stringContaining("guardrails.maxErrorRateDelta") as string,
    });
    await refused({ guardrails: { maxSpendUsdPerVariant: -1 } }).toMatchObject({
      code: "experiment.invalid",
    });

    expect(await app.experiments.list({ limit: 10 })).toEqual([]);
    await expect(app.experiments.list({ limit: 10, status: "active" } as never)).rejects.toThrow(
      "status",
    );
  });

  test("an experiment or a variant that is not there is experiment.not-found", async ({ app }) => {
    const { experimentId } = (await app.experiments.create(split())).experiment;
    const missing = { code: "experiment.not-found" };
    await expect(app.experiments.status("none")).rejects.toMatchObject(missing);
    await expect(app.experiments.gate("none", "v1")).rejects.toMatchObject(missing);
    await expect(app.experiments.gate(experimentId, "none")).rejects.toMatchObject(missing);
  });
});
