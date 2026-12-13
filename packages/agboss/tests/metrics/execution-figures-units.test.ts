/**
 * #1550: the instance's execution histograms and soft-limit counter, on a meter that records what it is told: only a
 * finished run is a point (a failed one is no distribution of what a call costs), in seconds, tokens and USD, labelled by
 * workflow and start; a counter or an instrument that throws is a warning, never the execution's failure.
 */
import { describe, expect, it } from "vitest";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import {
  executionFiguresOn,
  executionMetersOn,
  softLimitCounterOn,
} from "../../src/metrics/execution-figures.js";
import { METRICS } from "../../src/metrics/metric-catalog.js";
import { asFixture } from "../helpers/as-fixture.js";

interface Point {
  readonly name: string;
  readonly value: number;
  readonly labels: unknown;
}

function meterOf(options: { throws?: boolean } = {}) {
  const points: Point[] = [];
  const created: { kind: string; name: string; options: unknown }[] = [];
  const instrument = (kind: string, name: string, opts: unknown) => {
    created.push({ kind, name, options: opts });
    const record = (value: number, labels: unknown) => {
      if (options.throws === true) throw new Error("meter down");
      points.push({ name, value, labels });
    };
    return { record, add: record };
  };
  const meter = asFixture<never>({
    createHistogram: (name: string, opts: unknown) => instrument("histogram", name, opts),
    createCounter: (name: string, opts: unknown) => instrument("counter", name, opts),
  });
  const warned: string[] = [];
  const log = asFixture<never>({
    warn: (code: string, message: string) => warned.push(`${code}: ${message}`),
  });
  return { meter, points, created, warned, log };
}

const summary = {
  totalUsd: 0.5,
  outputTokens: 40,
  totalTokens: 100,
  activeDurationMs: 2500,
  wallDurationMs: 9000,
  pauseWaitMs: 6500,
};
const ended = (status: ExecutionHistoryStatus) => ({
  workflow: "desk-workflow",
  start: "desk-start",
  status,
  summary,
});

describe("#1550: the execution histograms", () => {
  it("a finished run is one point of each: active seconds, output tokens, USD, by workflow and start", () => {
    const { meter, points, log } = meterOf();

    executionFiguresOn(meter, log)(ended(ExecutionHistoryStatus.Finished));

    const labels = { workflow: "desk-workflow", start: "desk-start" };
    expect(points).toEqual([
      { name: "agboss.instance.executions.active_duration", value: 2.5, labels },
      { name: "agboss.instance.executions.output_tokens", value: 40, labels },
      { name: "agboss.instance.executions.spend", value: 0.5, labels },
    ]);
  });

  it("a run that did not finish is no point", () => {
    const { meter, points, log } = meterOf();
    const record = executionFiguresOn(meter, log);

    for (const status of [
      ExecutionHistoryStatus.Failed,
      ExecutionHistoryStatus.Cancelled,
      ExecutionHistoryStatus.Stopped,
    ])
      record(ended(status));

    expect(points).toEqual([]);
  });

  it("the instruments carry the catalog's unit, description and buckets", () => {
    const { meter, created, log } = meterOf();

    executionFiguresOn(meter, log);

    const specs = [
      METRICS.executionActiveDuration,
      METRICS.executionOutputTokens,
      METRICS.executionSpend,
    ];
    expect(created).toEqual(
      specs.map((spec) => ({
        kind: "histogram",
        name: spec.name,
        options: {
          unit: spec.unit,
          description: spec.description,
          advice: { explicitBucketBoundaries: [...spec.buckets] },
        },
      })),
    );
  });

  it("an instrument that throws is a warning, not a failure", () => {
    const { meter, warned, log } = meterOf({ throws: true });

    const record = executionFiguresOn(meter, log);
    expect(() => {
      record(ended(ExecutionHistoryStatus.Finished));
    }).not.toThrow();
    expect(warned).toEqual([
      "metrics.execution-unrecorded: an execution's figures were not recorded: Error: meter down",
    ]);
  });
});

describe("#1550: the soft-limit counter", () => {
  it("counts one per breach with its labels; a counter that throws is a warning", () => {
    const ok = meterOf();
    softLimitCounterOn(ok.meter, ok.log)({ workflow: "w", start: "s", dimension: "usd" });
    const bad = meterOf({ throws: true });
    softLimitCounterOn(bad.meter, bad.log)({ workflow: "w", start: "s", dimension: "usd" });

    expect(ok.points).toEqual([
      {
        name: "agboss.instance.executions.soft_limit_exceeded",
        value: 1,
        labels: { workflow: "w", start: "s", dimension: "usd" },
      },
    ]);
    expect(bad.warned).toEqual([
      "metrics.soft-limit-uncounted: a soft-limit count was not added: Error: meter down",
    ]);
  });

  it("the pair the instance tells: the histograms for an end, the counter for a breach", () => {
    const { meter, points, log } = meterOf();
    const meters = executionMetersOn(meter, log);

    meters.onEnded?.(ended(ExecutionHistoryStatus.Finished));
    meters.onSoftLimit?.({ workflow: "w", start: "s", dimension: "duration" });

    expect(points.map((one) => one.name)).toEqual([
      "agboss.instance.executions.active_duration",
      "agboss.instance.executions.output_tokens",
      "agboss.instance.executions.spend",
      "agboss.instance.executions.soft_limit_exceeded",
    ]);
  });
});
