/**
 * #1610 AC3: `createApp({ loggerProvider })` — every entry the framework and a `StepLogger` write is also
 * an OpenTelemetry `LogRecord`, masked and correlated with the active trace, beside the `Logger`; what
 * `app.close()` does to a caller's provider and to an adapter the application owns; a provider that
 * throws never fails a run.
 */
import { context, trace } from "@opentelemetry/api";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { buildApplication } from "../../src/application/create-app.js";
import { ExecutionStatus, Injectable, StepLogger } from "../../src/index.js";
import type { ExecutionOutput } from "../../src/app/types.js";
import {
  otelRecordOf,
  OtelLogSink,
  type LoggingAdapter,
  type OtelLogRecord,
} from "../../src/logging/otel-logs.js";
import { LogLevel } from "../../src/infrastructure/logger.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { execute } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { installAlsContext } from "./als-context.helper.js";
import { loggerFailures } from "./warnings.helper.js";
import {
  LogEmailPolicy,
  LoggingStart,
  SecretCodePolicy,
  loggingApplication,
  script,
} from "./logging.fixture.js";

let remove = (): void => undefined;
beforeAll(() => {
  remove = installAlsContext();
});
afterAll(() => {
  remove();
});

/** An in-memory exporter that keeps what it exported: its `shutdown` forgets the records, as an exporter's does. */
class KeepingExporter extends InMemoryLogRecordExporter {
  readonly all: ReadableLogRecord[] = [];

  override export(
    logs: ReadableLogRecord[],
    done: Parameters<InMemoryLogRecordExporter["export"]>[1],
  ): void {
    this.all.push(...logs);
    super.export(logs, done);
  }
}

/** The calls a provider was told, in order. */
const calls: string[] = [];

class CountingProvider extends LoggerProvider {
  override async forceFlush(): Promise<void> {
    calls.push("forceFlush");
    await super.forceFlush();
  }
  override async shutdown(): Promise<void> {
    calls.push("shutdown");
    await super.shutdown();
  }
}

beforeEach(() => {
  resetLogged();
  calls.length = 0;
  script.run = () => undefined;
});

function providerOf(): { exporter: KeepingExporter; provider: CountingProvider } {
  const exporter = new KeepingExporter();
  const provider = new CountingProvider({
    processors: [new SimpleLogRecordProcessor({ exporter })],
  });
  return { exporter, provider };
}

const recordOf = (exporter: KeepingExporter, code: string): ReadableLogRecord | undefined =>
  exporter.all.find((one) => one.attributes["agboss.log.code"] === code);

describe("AC3: the OpenTelemetry LogRecords of an application", () => {
  /** One traced step on a `LoggingAdapter` of ours, the application closed: what the exporter and the Logger got. */
  async function adapterRun(): Promise<{
    readonly exporter: KeepingExporter;
    readonly result: ExecutionOutput;
    readonly seen: { traceId?: string; spanId?: string };
    readonly destroyed: string[];
  }> {
    const tracer = new BasicTracerProvider().getTracer("test");
    const seen: { traceId?: string; spanId?: string } = {};
    script.run = (log) => {
      const span = tracer.startSpan("step");
      seen.traceId = span.spanContext().traceId;
      seen.spanId = span.spanContext().spanId;
      context.with(trace.setSpan(context.active(), span), () => {
        log.warn("order.checked", "mail bob@example.com SECRET-1", {
          contact: "bob@example.com",
          code: "SECRET-2",
        });
      });
      span.end();
    };
    const { exporter, provider } = providerOf();
    const adapter: LoggingAdapter = {
      loggerProvider: provider,
      forceFlush: () => provider.forceFlush(),
      shutdown: () => provider.shutdown(),
    };
    const destroyed: string[] = [];
    @Injectable()
    class Closing {
      onDestroy(): void {
        destroyed.push(calls.join(","));
      }
    }
    const { app } = await buildApplication(
      await applicationOf(
        loggingApplication({
          providers: [RecordingLogger, Closing],
          piiPolicies: [LogEmailPolicy],
          childPolicies: [SecretCodePolicy],
        }),
      ),
      { loggerProvider: adapter },
      { clock: new VirtualClock() },
    );
    const result = await execute(app, LoggingStart, { text: "hi" });
    await app.close();
    return { exporter, result, seen, destroyed };
  }

  it("AC3: emits correlated OTel LogRecords and flushes/shuts down adapter on close", async () => {
    const { exporter, result } = await adapterRun();

    expect(result.status).toBe(ExecutionStatus.Finished);
    const record = recordOf(exporter, "order.checked");
    expect(record?.body).toBe("mail <email> <secret-code>");
    expect(record?.severityText).toBe("WARNING");
    expect(record?.severityNumber).toBe(13);
    expect(record?.attributes).toMatchObject({
      "agboss.log.code": "order.checked",
      "agboss.run.id": result.executionId,
      "agboss.root_execution.id": result.executionId,
      "agboss.workflow.name": "logging-workflow",
      "agboss.step.node_id": "logging-action",
      "agboss.step.visit_number": 1,
      "agboss.tenant.id": "default",
      "session.id": result.threadId,
      contact: "<email>",
      code: "<secret-code>",
    });
    expect(typeof record?.attributes["agboss.lease.token"]).toBe("number");
    expect(typeof record?.attributes["service.instance.id"]).toBe("string");
  });

  it("AC3: the record belongs to the span that was active at the call", async () => {
    const { exporter, seen } = await adapterRun();

    const record = recordOf(exporter, "order.checked");
    expect(record?.spanContext?.traceId).toBe(seen.traceId);
    expect(record?.spanContext?.spanId).toBe(seen.spanId);
  });

  it("AC3: the adapter's provider is flushed, then shut down, before any onDestroy", async () => {
    const { destroyed } = await adapterRun();

    // the adapter's provider is flushed, then shut down, before any onDestroy
    expect(calls.slice(-2)).toEqual(["forceFlush", "shutdown"]);
    expect(destroyed).toHaveLength(1);
    expect(destroyed[0]?.endsWith("shutdown")).toBe(true);
  });

  it("AC3: no raw value reaches the exporter, the Logger gets the same trace, the framework's entries are records too", async () => {
    const { exporter, seen } = await adapterRun();

    expect(JSON.stringify(exporter.all.map((one) => [one.body, one.attributes]))).not.toMatch(
      /bob@example|SECRET-/,
    );
    expect(logged.find((entry) => entry.code === "order.checked")?.traceId).toBe(seen.traceId);
    expect(recordOf(exporter, "app.started")).toBeDefined();
  });

  it("AC3: a caller's own provider is flushed on close, never shut down", async () => {
    script.run = (log) => {
      log.info("seq.1", "one");
    };
    const { exporter, provider } = providerOf();
    const { app } = await buildApplication(
      await applicationOf(loggingApplication({ providers: [RecordingLogger] })),
      { loggerProvider: provider },
      { clock: new VirtualClock() },
    );
    await execute(app, LoggingStart, { text: "hi" });
    await app.close();

    expect(calls).toContain("forceFlush");
    expect(calls).not.toContain("shutdown");
    expect(recordOf(exporter, "seq.1")?.body).toBe("one");
    await provider.shutdown();
  });

  it("AC3: app.close() drops no trailing entry still waiting for an asynchronous detector", async () => {
    @Injectable({ deps: [StepLogger] })
    class Stopping {
      constructor(private readonly log: StepLogger) {}
      onStop(): void {
        for (let n = 1; n <= 5; n += 1)
          this.log.info(`seq.${String(n)}`, `value SECRET-${String(n)}`);
      }
    }
    const { exporter, provider } = providerOf();
    const { app } = await buildApplication(
      await applicationOf(
        loggingApplication({
          providers: [RecordingLogger, Stopping],
          childPolicies: [SecretCodePolicy],
        }),
      ),
      { loggerProvider: provider },
      { clock: new VirtualClock() },
    );
    await app.close();

    expect(
      exporter.all
        .filter(
          (one) =>
            typeof one.attributes["agboss.log.code"] === "string" &&
            one.attributes["agboss.log.code"].startsWith("seq."),
        )
        .map((one) => one.body),
    ).toEqual(Array.from({ length: 5 }, () => "value <secret-code>"));
    await provider.shutdown();
  });

  it("AC3: flushLogs drains the pending entries and flushes the provider", async () => {
    script.run = (log) => {
      log.info("seq.1", "SECRET-1");
    };
    const { exporter, provider } = providerOf();
    const { app } = await buildApplication(
      await applicationOf(
        loggingApplication({ providers: [RecordingLogger], childPolicies: [SecretCodePolicy] }),
      ),
      { loggerProvider: provider },
      { clock: new VirtualClock() },
    );
    await execute(app, LoggingStart, { text: "hi" });
    calls.length = 0;
    await app.flushLogs();

    expect(calls).toEqual(["forceFlush"]);
    expect(recordOf(exporter, "seq.1")?.body).toBe("<secret-code>");
    await app.close();
    await provider.shutdown();
  });

  it("AC3: an emit that throws is told to the process once and fails nothing", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    script.run = (log) => {
      log.info("seq.1", "one");
      log.info("seq.2", "two");
    };
    const emit = vi.fn(() => {
      throw new Error("collector down");
    });
    const { app } = await buildApplication(
      await applicationOf(loggingApplication({ providers: [RecordingLogger] })),
      { loggerProvider: { getLogger: () => ({ emit }) } },
      { clock: new VirtualClock() },
    );
    const result = await execute(app, LoggingStart, { text: "hi" });
    await app.close();

    expect(result.status).toBe(ExecutionStatus.Finished);
    expect(emit.mock.calls.length).toBeGreaterThan(2);
    expect(loggerFailures(warn)).toBe(1);
    expect(logged.filter((entry) => entry.code.startsWith("seq."))).toHaveLength(2);
    warn.mockRestore();
  });

  it("AC3: no loggerProvider, no OTel emitter: the Logger alone", async () => {
    script.run = (log) => {
      log.info("seq.1", "one");
    };
    const { app } = await buildApplication(
      await applicationOf(loggingApplication({ providers: [RecordingLogger] })),
      {},
      { clock: new VirtualClock() },
    );
    await execute(app, LoggingStart, { text: "hi" });
    await app.close();

    expect(logged.filter((entry) => entry.code === "seq.1")).toHaveLength(1);
  });
});

describe("AC3: the record of an entry", () => {
  const entry = {
    level: LogLevel.Error,
    code: "x.y",
    message: "boom",
    time: new Date("2026-01-05T00:00:00.000Z"),
    attributes: { "agboss.tenant.id": "spoofed", extra: [1, 2] },
    tenantId: "acme",
  };

  it("AC3: severity, body and times; only the keys it has; the framework's keys win over an attribute's", () => {
    const record: OtelLogRecord = otelRecordOf(entry);

    expect(record).toMatchObject({
      timestamp: entry.time,
      observedTimestamp: entry.time,
      severityNumber: 17,
      severityText: "ERROR",
      body: "boom",
    });
    expect(record.attributes).toEqual({
      "agboss.log.code": "x.y",
      "agboss.tenant.id": "acme",
      extra: [1, 2],
    });
    expect(record).not.toHaveProperty("context");
  });

  it("AC3: the scope is @agboss/core with the framework's version, asked once", () => {
    const getLogger = vi.fn(() => ({ emit: vi.fn() }));
    const sink = new OtelLogSink({ getLogger }, "9.9.9");

    sink.emit(entry);
    sink.emit(entry);

    expect(getLogger).toHaveBeenCalledTimes(1);
    expect(getLogger).toHaveBeenCalledWith("@agboss/core", "9.9.9");
  });

  it("AC3: an adapter without flush or shutdown closes quietly", async () => {
    const sink = new OtelLogSink(
      { loggerProvider: { getLogger: () => ({ emit: () => undefined }) } },
      "1",
    );

    await expect(sink.close()).resolves.toBeUndefined();
  });
});
