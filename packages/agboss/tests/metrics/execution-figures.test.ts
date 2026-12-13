/**
 * #1550 AC3: the instance publishes the distribution of what its finished root executions cost and how long
 * they ran — histograms of active time (s), output tokens and spend, labelled by workflow and start only — and
 * counts the soft-limit breaches by workflow, start and dimension; never a tenant, an id or a build.
 */
import { DataPointType } from "@opentelemetry/sdk-metrics";
import { beforeEach, describe, expect } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { EXECUTION_DURATION_BUCKETS } from "../../src/metrics/metric-catalog.js";
import { execute } from "../helpers/flow.js";
import { CeilingApplication, PacedStart, pace } from "../app/fixtures/soft-limits.application.js";
import { collect, instanceMeter, valueOf } from "./support/metric-reader.js";

const meter = instanceMeter();
const test = testWith(CeilingApplication, { instances: [{ meterProvider: meter.provider }] });

describe("#1550: the execution histograms and the soft-limit counter", () => {
  beforeEach(() => {
    pace.next = seconds(30);
  });

  test("a finished run is one point of each histogram; a run past a ceiling is one count", async ({
    app,
    clock,
  }) => {
    pace.clock = clock;
    await execute(app, PacedStart, { text: "slow" });
    const collected = await collect(meter);

    const duration = collected.get("agboss.instance.executions.active_duration");
    expect(duration?.data.dataPointType).toBe(DataPointType.HISTOGRAM);
    if (duration?.data.dataPointType !== DataPointType.HISTOGRAM) return;
    const [point] = duration.data.dataPoints;
    expect(point?.attributes).toEqual({
      workflow: "ceiling-workflow",
      start: "paced-workflow-start",
    });
    expect(point?.value.count).toBe(1);
    expect(point?.value.sum).toBe(30);
    expect(point?.value.buckets.boundaries).toEqual([...EXECUTION_DURATION_BUCKETS]);
    for (const name of ["output_tokens", "spend"]) {
      const found = collected.get(`agboss.instance.executions.${name}`);
      expect(found?.data.dataPointType).toBe(DataPointType.HISTOGRAM);
    }
    expect(
      valueOf(collected, "agboss.instance.executions.soft_limit_exceeded", {
        workflow: "ceiling-workflow",
        start: "paced-workflow-start",
        dimension: "duration",
      }),
    ).toBe(1);
  });
});
