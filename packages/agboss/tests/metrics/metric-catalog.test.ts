/**
 * #485 AC4, AC5 — the metrics are a contract: their names, kinds, units and label keys are the
 * documented ones (Wiki → Metrics; a change here is an announced change), an in-memory
 * OpenTelemetry reader gets them with their values, label values are bounded by the code (never a
 * tenant, an execution or a thread), an application with no meter provider reads no store for
 * metrics, and a closed instance's callbacks are gone.
 */
import { DataPointType } from "@opentelemetry/sdk-metrics";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChildExecutionQueueRepository,
  CompensationStatus,
  HandOverReason,
  LeaseTakeoverReason,
  type CompensationEndEvent,
  type ExecutionCancelEvent,
  type ExecutionEndEvent,
  type ExecutionErrorEvent,
  type ExecutionLeaseTakeoverEvent,
  type ExecutionStopEvent,
  type StepHandedOverEvent,
} from "../../src/index.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { buildLabelsOf } from "../../src/metrics/instance-metrics.js";
import { BuildStatus, UNATTESTED_BUILD } from "../../src/manifest/build-status.js";
import { METRICS, MetricKind } from "../../src/metrics/metric-catalog.js";
import { metricsObserverOf, unknownCostTallyOf } from "../../src/metrics/metrics-observer.js";
import { execute } from "../helpers/flow.js";
import {
  resetRemoteLog,
  RemoteItemWorkflowStart,
} from "../flow/runtime/fixtures/remote-children.workflow.js";
import { MetricsApplication } from "./fixtures/metrics.application.js";
import { collect, instanceMeter, type Collected } from "./support/metric-reader.js";

/** The announced catalog: name → kind, unit, label keys. */
const DOCUMENTED = {
  "agboss.instance.build": [
    MetricKind.ObservableGauge,
    "{build}",
    ["build_id", "attested", "unattested_reason"],
  ],
  "agboss.cluster.children.queued": [MetricKind.ObservableGauge, "{execution}", []],
  "agboss.cluster.children.running": [MetricKind.ObservableGauge, "{execution}", []],
  "agboss.cluster.children.oldest_queued.age": [MetricKind.ObservableGauge, "s", []],
  "agboss.cluster.outbound_calls.pending": [MetricKind.ObservableGauge, "{call}", []],
  "agboss.cluster.outbound_calls.oldest_pending.age": [MetricKind.ObservableGauge, "s", []],
  "agboss.cluster.roots.queued": [MetricKind.ObservableGauge, "{execution}", []],
  "agboss.cluster.roots.paused": [MetricKind.ObservableGauge, "{execution}", []],
  "agboss.cluster.roots.oldest_queued.age": [MetricKind.ObservableGauge, "s", []],
  "agboss.instance.roots.held_back": [MetricKind.ObservableGauge, "{execution}", []],
  "agboss.instance.roots.codec_skipped": [MetricKind.ObservableGauge, "{execution}", []],
  "agboss.cluster.experiments.oldest_queued.age": [MetricKind.ObservableGauge, "s", []],
  "agboss.cluster.shadows.queued": [MetricKind.ObservableGauge, "{execution}", []],
  "agboss.cluster.shadows.oldest_queued.age": [MetricKind.ObservableGauge, "s", []],
  "agboss.cluster.queue.tenants_active": [MetricKind.ObservableGauge, "{tenant}", []],
  "agboss.instance.queue.quota_skips": [MetricKind.Counter, "{look}", ["queue", "scope"]],
  "agboss.cluster.roots.unleased": [MetricKind.ObservableGauge, "{execution}", []],
  "agboss.cluster.roots.unclaimable": [MetricKind.ObservableGauge, "{execution}", ["state"]],
  "agboss.cluster.work.refused": [MetricKind.ObservableGauge, "{work}", ["kind", "reason"]],
  "agboss.cluster.wake_demand": [MetricKind.ObservableGauge, "{work}", ["queue", "tier"]],
  "agboss.cluster.schedules.due": [MetricKind.ObservableGauge, "{schedule}", []],
  "agboss.instance.schedules.fired": [
    MetricKind.Counter,
    "{execution}",
    ["schedule", "workflow", "start"],
  ],
  "agboss.instance.schedules.skipped": [MetricKind.Counter, "{slot}", ["schedule", "reason"]],
  "agboss.instance.step_slots.limit": [MetricKind.ObservableGauge, "{slot}", []],
  "agboss.instance.step_slots.busy": [MetricKind.ObservableGauge, "{slot}", []],
  "agboss.instance.step_slots.free": [MetricKind.ObservableGauge, "{slot}", []],
  "agboss.instance.steps.waiting": [MetricKind.ObservableGauge, "{step}", []],
  "agboss.instance.leases.held": [MetricKind.ObservableGauge, "{lease}", []],
  "agboss.instance.leases.takeovers": [MetricKind.Counter, "{takeover}", ["reason"]],
  "agboss.instance.steps.handed_over": [MetricKind.Counter, "{step}", ["reason"]],
  "agboss.instance.executions.ended": [
    MetricKind.Counter,
    "{execution}",
    ["workflow", "outcome", "is_shadow"],
  ],
  "agboss.instance.executions.active_duration": [MetricKind.Histogram, "s", ["workflow", "start"]],
  "agboss.instance.executions.output_tokens": [
    MetricKind.Histogram,
    "{token}",
    ["workflow", "start"],
  ],
  "agboss.instance.executions.spend": [MetricKind.Histogram, "USD", ["workflow", "start"]],
  "agboss.instance.executions.soft_limit_exceeded": [
    MetricKind.Counter,
    "{execution}",
    ["workflow", "start", "dimension"],
  ],
  "agboss.instance.costs.unknown": [MetricKind.Counter, "{pass}", ["workflow"]],
  "agboss.instance.costs.unknown_unrecorded": [MetricKind.Counter, "{read}", ["workflow"]],
  "agboss.instance.store_calls.timed_out": [
    MetricKind.Counter,
    "{call}",
    ["contract", "operation", "source", "kind"],
  ],
  "agboss.instance.compensations": [MetricKind.Counter, "{action}", ["workflow", "outcome"]],
  "agboss.instance.pauses.opened": [
    MetricKind.Counter,
    "{pause}",
    ["workflow", "target", "channel"],
  ],
  "agboss.instance.pauses.closed": [
    MetricKind.Counter,
    "{pause}",
    ["workflow", "target", "channel", "reason"],
  ],
  "agboss.instance.pauses.time_to_answer": [
    MetricKind.Histogram,
    "s",
    ["workflow", "target", "channel"],
  ],
  "agboss.instance.pauses.timeout_changed": [
    MetricKind.Counter,
    "{pause}",
    ["workflow", "target", "channel"],
  ],
  "agboss.instance.pauses.reassigned": [
    MetricKind.Counter,
    "{pause}",
    ["workflow", "target", "channel"],
  ],
  "agboss.instance.pauses.answers_not_taken": [
    MetricKind.Counter,
    "{pause}",
    ["workflow", "target", "channel", "reason"],
  ],
  "agboss.instance.pauses.poll_failures": [
    MetricKind.Counter,
    "{poll}",
    ["workflow", "target", "channel"],
  ],
  "agboss.cluster.pauses.notices.waiting": [MetricKind.ObservableGauge, "{mailbox}", []],
  "agboss.cluster.pauses.notices.dead": [MetricKind.ObservableGauge, "{mailbox}", []],
  "agboss.instance.executions.held": [MetricKind.Counter, "{execution}", ["workflow", "reason"]],
  "agboss.cluster.executions.held": [MetricKind.ObservableGauge, "{execution}", []],
  "agboss.cluster.executions.held.by_reason": [
    MetricKind.ObservableGauge,
    "{execution}",
    ["reason"],
  ],
  "agboss.cluster.executions.oldest_held.age": [MetricKind.ObservableGauge, "s", ["reason"]],
  "agboss.instance.holds.policy_actions": [
    MetricKind.Counter,
    "{action}",
    ["workflow", "reason", "action", "outcome"],
  ],
  "agboss.instance.experiments.looks": [MetricKind.Counter, "{look}", ["outcome"]],
  "agboss.instance.experiments.shadow_dropped": [MetricKind.Counter, "{execution}", ["reason"]],
  "agboss.instance.pii.tool_answers_withheld": [MetricKind.Counter, "{call}", ["workflow", "tool"]],
  "agboss.instance.resume.skipped_newer_format": [MetricKind.Counter, "{execution}", []],
  "agboss.instance.resume.skipped_answer": [MetricKind.Counter, "{pause}", []],
  "agboss.instance.models.calls": [
    MetricKind.Counter,
    "{call}",
    ["provider", "model", "operation", "workflow", "outcome"],
  ],
  "agboss.instance.models.call.duration": [
    MetricKind.Histogram,
    "s",
    ["provider", "model", "operation"],
  ],
  "agboss.instance.models.ttft": [MetricKind.Histogram, "s", ["provider", "model"]],
  "agboss.instance.models.tokens": [
    MetricKind.Counter,
    "{token}",
    ["provider", "model", "workflow", "kind"],
  ],
  "agboss.instance.models.spend": [MetricKind.Counter, "USD", ["provider", "model", "workflow"]],
  "agboss.instance.models.queue.waiting": [MetricKind.ObservableGauge, "{call}", ["provider"]],
  "agboss.instance.models.queue.wait": [MetricKind.Histogram, "s", ["provider"]],
  "agboss.instance.models.rate_limit.throttles": [MetricKind.Counter, "{throttle}", ["provider"]],
  "agboss.cluster.models.circuit.state": [
    MetricKind.ObservableGauge,
    "{state}",
    ["provider", "state"],
  ],
  "agboss.instance.models.circuit.transitions": [
    MetricKind.Counter,
    "{transition}",
    ["provider", "from", "to"],
  ],
  "agboss.instance.models.fallbacks": [
    MetricKind.Counter,
    "{fallback}",
    ["from_provider", "to_provider", "from_model", "to_model", "reason"],
  ],
  "agboss.instance.rag.retrievals": [
    MetricKind.Counter,
    "{retrieval}",
    ["rag", "workflow", "mode", "outcome"],
  ],
  "agboss.instance.rag.retrieval.duration": [MetricKind.Histogram, "s", ["rag", "mode"]],
  "agboss.instance.rag.retrieval.results": [MetricKind.Histogram, "{document}", ["rag", "mode"]],
  "agboss.instance.rag.reranks": [
    MetricKind.Counter,
    "{rerank}",
    ["rag", "reranker", "workflow", "outcome"],
  ],
  "agboss.instance.rag.rerank.duration": [MetricKind.Histogram, "s", ["rag", "reranker"]],
  "agboss.instance.channels.deliveries": [
    MetricKind.Counter,
    "{delivery}",
    ["channel", "kind", "outcome"],
  ],
  "agboss.instance.channels.delivery.duration": [MetricKind.Histogram, "s", ["channel", "kind"]],
  "agboss.instance.channels.inbound": [
    MetricKind.Counter,
    "{event}",
    ["channel", "transport", "outcome"],
  ],
  "agboss.instance.channels.inbound.duration": [
    MetricKind.Histogram,
    "s",
    ["channel", "transport"],
  ],
} as const;

const KIND_OF_TYPE: Readonly<Record<string, MetricKind>> = {
  [DataPointType.GAUGE]: MetricKind.ObservableGauge,
  [DataPointType.SUM]: MetricKind.Counter,
  [DataPointType.HISTOGRAM]: MetricKind.Histogram,
};

/** Every label value the code can give, by key. */
const BOUNDED: Readonly<Record<string, readonly (string | boolean)[]>> = {
  reason: [
    ...Object.values(LeaseTakeoverReason),
    ...Object.values(HandOverReason),
    ...Object.values(HoldReason),
  ],
  // `done`: a look of the experiments' monitor (#1665)
  outcome: ["finished", "failed", "cancelled", "done", ...Object.values(CompensationStatus)],
  workflow: ["metrics-batch-workflow", "remote-item-workflow"],
  // the start an execution entered through (#1550): the application's own names
  start: ["remote-item-workflow-start", "metrics-batch-workflow-start"],
  dimension: ["duration", "output-tokens", "usd"],
  // an instance with no manifest: the one build there is (#1461)
  build_id: ["none"],
  attested: [false],
  unattested_reason: ["not-attested"],
  // the kinds of work an autoscaler is told of (#786); every root is of one tier until #1616
  queue: ["roots", "children", "pauses", "holds", "schedules", "erasures"],
  tier: ["default"],
  // the queued roots pinned to a build with no worker (#786)
  state: ["unregistered", "offline"],
};

const meter = instanceMeter();
const metered = testWith(MetricsApplication, { instances: [{ meterProvider: meter.provider }] });
// an Api instance runs no background claimer: a read of the child queue is the metrics' (the root claimer of an All one reads it too, #1614)
const unmetered = testWith(MetricsApplication, { instances: [{ role: ExecutionRole.Api }] });
const closing = instanceMeter();
const closed = testWith(MetricsApplication, {
  instances: [{ meterProvider: closing.provider, role: ExecutionRole.Api }],
});

beforeEach(resetRemoteLog);
afterEach(() => {
  vi.restoreAllMocks();
});

/** An event with only the fields the metrics read (and ids they must never read). */
const eventOf = <TEvent>(fields: Partial<TEvent> & object): TEvent => fields as TEvent;

/** Each collected metric's kind, unit and label keys. */
const shapesOf = (collected: Collected) =>
  Object.fromEntries(
    [...collected.values()].map(({ data, points }) => [
      data.descriptor.name,
      [
        KIND_OF_TYPE[data.dataPointType],
        data.descriptor.unit,
        [...new Set(points.flatMap((point) => Object.keys(point.attributes)))],
      ],
    ]),
  );

describe("#485 AC4: the catalog", () => {
  it("#889 AC1 / #485 AC4: the names, kinds, units and label keys are the documented ones — no unit in a name, leases.* plural, outcome on compensations", () => {
    const catalog = Object.fromEntries(
      Object.values(METRICS).map((spec) => [spec.name, [spec.kind, spec.unit, spec.labels]]),
    );

    expect(catalog).toEqual(DOCUMENTED);
    for (const spec of Object.values(METRICS)) expect(spec.description.length).toBeGreaterThan(10);
  });

  it("AC4: every counter's label comes from an event's enum or workflow name, never an id", async () => {
    const { provider, reader } = instanceMeter();
    const observer = metricsObserverOf(provider.getMeter("test"));
    const workflow = {
      name: "remote-item-workflow",
      version: "1.0.0",
      startedVersion: "1.0.0",
      configHash: "c0ffee",
    };
    // the ids an event carries: none of them may become a label
    const ids = { executionId: "e-1", tenantId: "t-1", threadId: "th-1", rootExecutionId: "r-1" };
    await observer.onExecutionLeaseTakeover?.(
      eventOf<ExecutionLeaseTakeoverEvent>({ ...ids, reason: LeaseTakeoverReason.RemoteChild }),
    );
    await observer.onStepHandedOver?.(
      eventOf<StepHandedOverEvent>({ ...ids, workflow, reason: HandOverReason.Fenced }),
    );
    const cancelled = new ExecutionCancelledError({ message: "cancelled" });
    await observer.onExecutionError?.(
      eventOf<ExecutionErrorEvent>({ ...ids, workflow, error: cancelled }),
    );
    await observer.onExecutionError?.(
      eventOf<ExecutionErrorEvent>({ ...ids, workflow, error: new Error("boom") }),
    );
    await observer.onCompensationEnd?.(
      eventOf<CompensationEndEvent>({ ...ids, workflow, status: CompensationStatus.Failed }),
    );

    const collected = await collect({ provider, reader });
    const points = [...collected.values()].flatMap((metric) => metric.points);
    expect(points.map((point) => point.attributes)).toEqual([
      { reason: "remote-child" },
      { reason: "fenced" },
      { workflow: "remote-item-workflow", outcome: "cancelled" },
      { workflow: "remote-item-workflow", outcome: "failed" },
      { workflow: "remote-item-workflow", outcome: "failed" },
    ]);
  });
});

describe("#1341: a cancel and a stop are counted as their own outcomes, never as failures", () => {
  const workflow = { name: "cw", version: "1", startedVersion: "1", configHash: "c" };

  it("onExecutionCancel counts `cancelled`, onExecutionStop counts `stopped`, and neither counts `failed`", async () => {
    const { provider, reader } = instanceMeter();
    const observer = metricsObserverOf(provider.getMeter("test"));

    await observer.onExecutionCancel?.(eventOf<ExecutionCancelEvent>({ workflow }));
    await observer.onExecutionStop?.(eventOf<ExecutionStopEvent>({ workflow }));

    const collected = await collect({ provider, reader });
    const points = [...collected.values()].flatMap((metric) => metric.points);
    expect(points.map((point) => point.attributes)).toEqual([
      { workflow: "cw", outcome: "cancelled" },
      { workflow: "cw", outcome: "stopped" },
    ]);
  });
});

describe("#875: the lost passes of unknown cost", () => {
  const workflow = {
    name: "lost-pass-workflow",
    version: "1",
    startedVersion: "1",
    configHash: "c",
  };

  it("AC1: each Unknown entry is counted as a pass records it, by workflow — not again at the execution's end or error", async () => {
    const { provider, reader } = instanceMeter();
    const meter = provider.getMeter("test");
    const tally = unknownCostTallyOf(meter, { warn: vi.fn() } as never);
    const observer = metricsObserverOf(meter);

    tally.recorded("lost-pass-workflow", 2);
    tally.recorded("lost-pass-workflow", 1);
    await observer.onExecutionEnd?.(
      eventOf<ExecutionEndEvent>({ workflow, spend: { unknownCalls: 2 } as never }),
    );
    await observer.onExecutionError?.(
      eventOf<ExecutionErrorEvent>({
        workflow,
        error: new ExecutionCancelledError({ message: "cancelled" }),
      }),
    );

    const unknown = (await collect({ provider, reader })).get("agboss.instance.costs.unknown");
    expect(unknown?.points).toEqual([{ attributes: { workflow: "lost-pass-workflow" }, value: 3 }]);
  });

  it("AC2: each failed read of a tree's lost passes is counted, by workflow", async () => {
    const { provider, reader } = instanceMeter();
    const tally = unknownCostTallyOf(provider.getMeter("test"), { warn: vi.fn() } as never);

    tally.unrecorded("lost-pass-workflow");
    tally.unrecorded("lost-pass-workflow");

    const unrecorded = (await collect({ provider, reader })).get(
      "agboss.instance.costs.unknown_unrecorded",
    );
    expect(unrecorded?.points).toEqual([
      { attributes: { workflow: "lost-pass-workflow" }, value: 2 },
    ]);
  });

  it("a counter that throws is a warning, never the step's or the takeover's failure", () => {
    const failing = {
      add: () => {
        throw new Error("exporter down");
      },
    };
    const meter = { createCounter: () => failing } as never;
    const log = { warn: vi.fn() };
    const tally = unknownCostTallyOf(meter, log as never);

    expect(() => {
      tally.recorded("lost-pass-workflow", 1);
      tally.unrecorded("lost-pass-workflow");
    }).not.toThrow();
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith(
      "metrics.unknown-cost-uncounted",
      expect.stringContaining("exporter down"),
    );
  });
});

describe("#1461 AC4, AC5: the build gauge", () => {
  it("is 1, labelled by the build's id, whether it is attested and why not", () => {
    expect(buildLabelsOf({ status: BuildStatus.Attested, buildId: "abc" })).toEqual({
      build_id: "abc",
      attested: true,
    });
    expect(buildLabelsOf({ status: BuildStatus.Attested })).toEqual({
      build_id: "none",
      attested: true,
    });
    expect(buildLabelsOf(UNATTESTED_BUILD)).toEqual({
      build_id: "none",
      attested: false,
      unattested_reason: "not-attested",
    });
    expect(
      buildLabelsOf({ status: BuildStatus.Overridden, reason: "hotfix #12", buildId: "x" }),
    ).toEqual({ build_id: "none", attested: false, unattested_reason: "hotfix #12" });
  });

  metered("an instance with no manifest reads 1 with the unattested labels", async ({ app }) => {
    await app.ready();
    const points = (await collect(meter)).get("agboss.instance.build")?.points ?? [];
    expect(points).toEqual([
      {
        attributes: { build_id: "none", attested: false, unattested_reason: "not-attested" },
        value: 1,
      },
    ]);
  });
});

describe("#485 AC5: through an in-memory OpenTelemetry reader", () => {
  metered(
    "AC5: an in-memory OTel reader gets the same names and values; 30 executions over 10 tenants keep the labels bounded",
    async ({ app }) => {
      for (let run = 0; run < 30; run += 1) {
        const tenant = { tenantId: `tenant-${String(run % 10)}` };
        const outcome = run % 7 === 0 ? ("fail" as const) : ("ok" as const);
        await execute(
          app,
          RemoteItemWorkflowStart,
          { name: `i-${String(run)}`, delay: 0, outcome },
          {
            tenant,
          },
        ).catch(() => undefined);
      }

      const collected = await collect(meter);

      const shapes = shapesOf(collected);
      for (const [name, shape] of Object.entries(shapes)) {
        const [kind, unit, labels] = DOCUMENTED[name as keyof typeof DOCUMENTED];
        // a shadow's alone (#1665): live work has no such label
        const live = labels.filter((label) => label !== "is_shadow");
        expect(shape, name).toEqual([kind, unit, live]);
      }
      expect(Object.keys(shapes)).toEqual(
        expect.arrayContaining([
          "agboss.cluster.children.queued",
          "agboss.instance.step_slots.busy",
          "agboss.instance.leases.held",
          "agboss.instance.executions.ended",
        ]),
      );
      const ended = collected.get("agboss.instance.executions.ended")?.points ?? [];
      expect(ended.map((point) => [point.attributes, point.value])).toEqual(
        expect.arrayContaining([
          [{ workflow: "remote-item-workflow", outcome: "finished" }, 25],
          [{ workflow: "remote-item-workflow", outcome: "failed" }, 5],
        ]),
      );
      for (const { points } of collected.values())
        for (const point of points)
          for (const [key, value] of Object.entries(point.attributes))
            expect(BOUNDED[key], `${key}=${String(value)}`).toContain(value);
    },
  );

  unmetered("AC5: no meter provider — no store is read for metrics", async ({ app, clock }) => {
    await app.ready();
    const read = vi.spyOn(app.resolve(ChildExecutionQueueRepository), "countByStatus");

    await execute(app, RemoteItemWorkflowStart, { name: "a", delay: 0, outcome: "ok" });
    for (let second = 0; second < 5; second += 1) await clock.advance(seconds(1));

    expect(read).not.toHaveBeenCalled();
  });

  closed("AC5: after close() no callback reads a store", async ({ app }) => {
    await app.ready();
    const read = vi.spyOn(app.resolve(ChildExecutionQueueRepository), "countByStatus");
    await collect(closing);
    expect(read).toHaveBeenCalledTimes(1);

    await app.close();
    await collect(closing);
    await collect(closing);

    // the SDK may repeat a gauge's last value; what matters is that nothing asks a closed store
    expect(read).toHaveBeenCalledTimes(1);
  });
});
