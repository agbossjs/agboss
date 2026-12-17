/**
 * #1610 AC1: the enriched `LogEntry` and `JsonLogger` — one line of JSON per entry with the cloud
 * severity, the entry's place in the system (instance, build, tenant, execution tree, step, lease) and
 * its trace; `dialect: "gcp"` adds Cloud Logging's trace keys; `ConsoleLogger` keeps its human line.
 */
import { context, trace } from "@opentelemetry/api";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { buildApplication } from "../../src/application/create-app.js";
import {
  JsonLogger,
  jsonRecordOf,
  OTEL_SEVERITY,
  type JsonLoggerOptions,
} from "../../src/logging/json-logger.js";
import type { ExecutionOutput } from "../../src/app/types.js";
import { formatLogEntry, LogLevel, type LogEntry } from "../../src/infrastructure/logger.js";
import { BuildStatus } from "../../src/manifest/build-status.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { execute } from "../helpers/flow.js";
import { installAlsContext } from "./als-context.helper.js";
import { LoggingStart, loggingApplication, script } from "./logging.fixture.js";

const at = new Date("2026-01-05T15:02:11.250Z");

/** A stream that keeps what is written to it. */
const streamOf = (): { readonly lines: string[]; write: (text: string) => boolean } => {
  const lines: string[] = [];
  return {
    lines,
    write: (text) => {
      lines.push(text);
      return true;
    },
  };
};

const parsed = (lines: readonly string[]): Record<string, unknown>[] =>
  lines.map((line) => JSON.parse(line) as Record<string, unknown>);

describe("AC1: the severity of each level", () => {
  it("AC1: DEBUG 5, INFO 9, WARNING 13, ERROR 17", () => {
    expect(
      Object.fromEntries(Object.entries(OTEL_SEVERITY).map(([level, one]) => [level, one])),
    ).toEqual({
      debug: { text: "DEBUG", number: 5 },
      info: { text: "INFO", number: 9 },
      warn: { text: "WARNING", number: 13 },
      error: { text: "ERROR", number: 17 },
    });
  });
});

describe("AC1: the record of an entry", () => {
  const entry: LogEntry = {
    level: LogLevel.Warn,
    code: "tool.order-checked",
    message: "checked",
    time: at,
    instanceId: "i-1",
    traceId: "0af7651916cd43dd8448eb211c80319c",
    spanId: "b7ad6b7169203331",
    traceFlags: 1,
    attributes: { n: 1 },
  };

  it("AC1: keys in order, undefined ones never written", () => {
    const record = jsonRecordOf({ ...entry, buildId: undefined });

    expect(Object.keys(record)).toEqual([
      "timestamp",
      "severity",
      "severityNumber",
      "level",
      "code",
      "message",
      "instanceId",
      "traceId",
      "spanId",
      "traceFlags",
      "attributes",
    ]);
    expect(record).toMatchObject({
      timestamp: "2026-01-05T15:02:11.250Z",
      severity: "WARNING",
      severityNumber: 13,
      level: "warn",
    });
  });

  it("AC1: gcp adds the trace keys, with the project when given and the bare id when not", () => {
    expect(jsonRecordOf(entry, { dialect: "gcp", gcpProjectId: "acme-prod" })).toMatchObject({
      "logging.googleapis.com/trace": "projects/acme-prod/traces/0af7651916cd43dd8448eb211c80319c",
      "logging.googleapis.com/spanId": "b7ad6b7169203331",
      "logging.googleapis.com/trace_sampled": true,
    });
    expect(jsonRecordOf({ ...entry, traceFlags: 0 }, { dialect: "gcp" })).toMatchObject({
      "logging.googleapis.com/trace": "0af7651916cd43dd8448eb211c80319c",
      "logging.googleapis.com/trace_sampled": false,
    });
  });

  it("AC1: gcp adds nothing without a trace, and the standard dialect never", () => {
    const bare: LogEntry = {
      ...entry,
      traceId: undefined,
      spanId: undefined,
      traceFlags: undefined,
    };

    expect(Object.keys(jsonRecordOf(bare, { dialect: "gcp" }))).not.toContain(
      "logging.googleapis.com/trace",
    );
    expect(Object.keys(jsonRecordOf(entry))).not.toContain("logging.googleapis.com/trace");
  });

  it("AC1: one line, a bigint written as digits, a newline in the message escaped", () => {
    const stream = streamOf();
    const logger = JsonLogger.configure({ stream });

    new (logger as new () => JsonLogger)().write({
      ...entry,
      message: "a\nb",
      attributes: { big: 10n as unknown as number },
    });

    expect(stream.lines).toHaveLength(1);
    expect(stream.lines[0]?.endsWith("\n")).toBe(true);
    expect(stream.lines[0]?.slice(0, -1)).not.toContain("\n");
    expect(parsed(stream.lines)[0]).toMatchObject({ message: "a\nb", attributes: { big: "10" } });
  });

  it("AC1: configure gives a class of the framework's Logger named JsonLogger; the default writes to stderr", () => {
    const configured = JsonLogger.configure({ dialect: "gcp" });

    expect(configured.name).toBe("JsonLogger");
    expect(new (configured as new () => JsonLogger)()).toBeInstanceOf(JsonLogger);
    expect(new JsonLogger()).toBeInstanceOf(JsonLogger);
  });
});

describe("AC1: ConsoleLogger's human line", () => {
  it("AC1: appends traceId and the attributes as key=json, only when present", () => {
    const entry: LogEntry = {
      level: LogLevel.Info,
      code: "x",
      message: "hello",
      time: at,
      traceId: "0af7651916cd43dd8448eb211c80319c",
      attributes: { a: 1, b: "x" },
    };

    expect(formatLogEntry(entry)).toBe(
      '15:02:11 INFO  hello traceId=0af7651916cd43dd8448eb211c80319c a=1 b="x"',
    );
    expect(formatLogEntry({ ...entry, traceId: undefined, attributes: {} })).toBe(
      "15:02:11 INFO  hello",
    );
  });
});

describe("AC1: JsonLogger in an application", () => {
  let remove = (): void => undefined;
  beforeAll(() => {
    remove = installAlsContext();
  });
  afterAll(() => {
    remove();
  });

  /** One run with `options` on a `JsonLogger`: the line the step wrote, the run and what the step saw. */
  async function runWith(options: JsonLoggerOptions): Promise<{
    readonly line: Record<string, unknown> | undefined;
    readonly lines: Record<string, unknown>[];
    readonly result: ExecutionOutput;
    readonly clock: VirtualClock;
    readonly seen: { traceId?: string; spanId?: string };
  }> {
    const provider = new BasicTracerProvider();
    const tracer = provider.getTracer("test");
    const stream = streamOf();
    const seen: { traceId?: string; spanId?: string } = {};
    script.run = (log) => {
      const span = tracer.startSpan("step");
      seen.traceId = span.spanContext().traceId;
      seen.spanId = span.spanContext().spanId;
      context.with(trace.setSpan(context.active(), span), () => {
        log.info("order.checked", "checked", { order: "o-1", nested: { n: [1, 2] } });
      });
      span.end();
    };
    const clock = new VirtualClock();
    const { app } = await buildApplication(
      await applicationOf(
        loggingApplication({ providers: [JsonLogger.configure({ ...options, stream })] }),
      ),
      { tracerProvider: provider },
      { clock, build: { status: BuildStatus.Attested, buildId: "manifest-9" } },
    );
    const result = await execute(app, LoggingStart, { text: "hi" });
    await app.close();
    await provider.shutdown();
    const lines = parsed(stream.lines);
    return { line: lines.find((one) => one.code === "order.checked"), lines, result, clock, seen };
  }

  it("AC1: formats standard and gcp NDJSON with topology, lease, build and trace fields", async () => {
    const gcp = await runWith({ dialect: "gcp", gcpProjectId: "acme-prod" });
    const standard = await runWith({});

    for (const { line, result, clock, seen } of [gcp, standard]) {
      expect(line).toMatchObject({
        timestamp: clock.now().toISOString(),
        severity: "INFO",
        severityNumber: 9,
        level: "info",
        code: "order.checked",
        message: "checked",
        buildId: "manifest-9",
        tenantId: "default",
        rootExecutionId: result.executionId,
        executionId: result.executionId,
        threadId: result.threadId,
        workflow: "logging-workflow",
        nodeId: "logging-action",
        visitNumber: 1,
        copyNumber: 1,
        traceId: seen.traceId,
        spanId: seen.spanId,
        traceFlags: 1,
        attributes: { order: "o-1", nested: { n: [1, 2] } },
      });
      expect(typeof line?.instanceId).toBe("string");
      expect(typeof line?.leaseToken).toBe("number");
      expect(line).not.toHaveProperty("parentExecutionId");
      expect(line).not.toHaveProperty("callId");
    }
    expect(gcp.line).toMatchObject({
      "logging.googleapis.com/trace": `projects/acme-prod/traces/${String(gcp.seen.traceId)}`,
      "logging.googleapis.com/spanId": gcp.seen.spanId,
      "logging.googleapis.com/trace_sampled": true,
    });
    expect(
      Object.keys(standard.line ?? {}).filter((key) => key.startsWith("logging.google")),
    ).toEqual([]);
  });

  it("AC1: every framework line is JSON too, carrying the instance and the attested build", async () => {
    const { line, lines } = await runWith({});

    expect(lines.length).toBeGreaterThan(1);
    for (const framework of lines) {
      expect(framework.instanceId).toBe(line?.instanceId);
      expect(framework.buildId).toBe("manifest-9");
      expect(typeof framework.severity).toBe("string");
    }
  });

  it("AC1: an unattested build leaves buildId out, and a step with no trace writes none", async () => {
    const stream = streamOf();
    script.run = (log) => {
      log.warn("x.y", "plain");
    };
    const { app } = await buildApplication(
      await applicationOf(loggingApplication({ providers: [JsonLogger.configure({ stream })] })),
      {},
      { clock: new VirtualClock() },
    );
    await execute(app, LoggingStart, { text: "hi" });
    await app.close();

    const line = parsed(stream.lines).find((one) => one.code === "x.y");
    expect(line).toMatchObject({ severity: "WARNING", severityNumber: 13, level: "warn" });
    expect(line).not.toHaveProperty("buildId");
    expect(line).not.toHaveProperty("traceId");
    expect(line).not.toHaveProperty("attributes");
  });
});
