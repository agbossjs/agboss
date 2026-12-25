/**
 * #1665 (review B7): what an application's own observer posts to a webhook or an alert is about real work: it is told of no shadow
 * unless it asks (`includeShadows`), and then every event says `isShadow`.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { ExperimentMode } from "../../src/experiments/types.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { ObservedVariantApplication, told } from "./fixtures/variant-app/observed.application.js";
import {
  AnswerDto,
  resetRan,
  VariantAgent,
  VariantStart,
} from "./fixtures/variant-app/variant.application.js";
import { collect, instanceMeter } from "../metrics/support/metric-reader.js";

beforeEach(() => {
  resetRan();
  told.length = 0;
});

const meter = instanceMeter();
const test = testWith(ObservedVariantApplication, {
  instances: [
    { role: ExecutionRole.Ingress },
    { role: ExecutionRole.Worker, meterProvider: meter.provider },
  ],
});

describe("#1665: the application's observers and a shadow", () => {
  test("one is told of live executions alone; one that asked is told of both, each shadow event marked", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "one" }));
    const [ingress, worker] = apps;
    if (ingress === undefined || worker === undefined) throw new Error("two instances");
    await ingress.ready();
    await experimentsOfApp(ingress)?.service.create({
      name: "mirror",
      workflow: "variant-workflow",
      tenantScope: "default",
      mode: ExperimentMode.ShadowMirror,
      control: { profile: "test" },
      variants: [{ variantId: "v1", profile: "economy", weightBps: 10_000 }],
      guardrails: {},
      criteria: {},
    });
    const live = await ingress.enqueue(VariantStart, { text: "find", limit: 3 } as never);
    await worker.ready();
    await expect.poll(() => told.filter((one) => one.hook === "compared-end").length).toBe(2);

    const of = (isLive: boolean) =>
      told.filter((one) => (one.executionId === live.executionId) === isLive);
    expect(
      of(true)
        .map((one) => one.hook)
        .sort(),
    ).toEqual(["compared-end", "compared-model", "compared-start", "end", "start"]);
    expect(of(true).every((one) => !("isShadow" in one.event))).toBe(true);
    expect(of(false).map((one) => one.hook)).toEqual([
      "compared-start",
      "compared-model",
      "compared-end",
    ]);
    expect(of(false).every((one) => one.event.isShadow === true)).toBe(true);

    const ended = (await collect(meter)).get("agboss.instance.executions.ended")?.points;
    expect(ended).toHaveLength(2);
    expect(ended).toEqual(
      expect.arrayContaining([
        { attributes: { workflow: "variant-workflow", outcome: "finished" }, value: 1 },
        {
          attributes: { workflow: "variant-workflow", outcome: "finished", is_shadow: "true" },
          value: 1,
        },
      ]),
    );
  });
});
