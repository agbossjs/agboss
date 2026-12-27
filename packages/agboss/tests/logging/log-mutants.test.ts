/**
 * #1610: the places of a log entry the other tests leave open — where a step's place and trace come from,
 * what a mask may answer with, a provider that misbehaves, the detector's bound.
 */
import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../src/flow/context/application-context.js";
import { ExecutionContext } from "../../src/flow/context/execution-context.js";
import { TenantContext } from "../../src/flow/context/tenant-context.js";
import { runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { jsonRecordOf } from "../../src/logging/json-logger.js";
import { LogLevel, Logger, type LogEntry } from "../../src/infrastructure/logger.js";
import { LogPipeline } from "../../src/logging/log-pipeline.js";
import { callSiteOf } from "../../src/logging/call-site.js";
import { Text } from "../../src/dto/index.js";
import { PiiAction } from "../../src/pii/index.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { ms } from "../../src/units/index.js";
import {
  attributesOf,
  attributeValueOf,
  failedPayload,
  hiddenPayload,
  isMaskable,
  MASK_FAILED,
  maskedLater,
  maskedNow,
  payloadOf,
} from "../../src/logging/log-payload.js";
import {
  isLoggingAdapter,
  OtelLogSink,
  otelRecordOf,
  otelSeam,
  type OtelLoggerProvider,
} from "../../src/logging/otel-logs.js";
import { StepLogger, STEP_LOGGER_OUTSIDE_APPLICATION } from "../../src/logging/step-logger.js";
import { BuildStatus } from "../../src/manifest/build-status.js";
import type { ObservabilityMask } from "../../src/pii/observability-mask.js";
import { detectorTimeoutOf } from "../../src/pii/detector-timeout.js";
import type { PiiPolicySet as PiiPolicySetType } from "../../src/pii/policy-set.js";
import { VirtualClock } from "../../src/testing/clock.js";

/** The entry at `at`: a test that reads one that was not written fails here. */
function entryAt(written: readonly LogEntry[], at: number): LogEntry {
  const entry = written[at];
  if (entry === undefined) throw new Error(`no entry at ${String(at)}`);
  return entry;
}

const GOOD_TRACE = { traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: 1 };

/** A mask that keeps everything and answers at once; `seen` is what it was asked. */
function plainMask(seen: unknown[] = []): ObservabilityMask {
  return {
    isSyncOnly: true,
    valueNow: (value) => {
      seen.push(value);
      return value;
    },
    value: (value) => {
      seen.push(value);
      return Promise.resolve(value);
    },
    text: (text) => text,
    traceData: (value) => Promise.resolve(value),
  };
}

function pipelineOf(
  mask: ObservabilityMask,
  options: { build?: { status: BuildStatus; buildId?: string }; clock?: VirtualClock } = {},
): { pipeline: LogPipeline; written: LogEntry[] } {
  const written: LogEntry[] = [];
  class Keeping extends Logger {
    write(entry: LogEntry): void {
      written.push(entry);
    }
  }
  const application = { instanceId: "i-1" } as ApplicationContext;
  const pipeline = new LogPipeline();
  pipeline.bind({
    logger: new Keeping(),
    clock: options.clock ?? new VirtualClock(),
    application,
    build: options.build,
    mask,
    contexts: { application, tenantContext: TenantContext, executionContext: ExecutionContext },
    fieldKey: "k",
  });
  return { pipeline, written };
}

const rootFacts = {
  executionId: "e-root",
  threadId: "t-1",
  ownerId: undefined,
  signal: new AbortController().signal,
  workflow: { name: "wf" },
  tenant: { tenantId: "ten" },
  values: {},
};

/** A step's frame spec, with what a test varies. */
function frameOf(
  over: {
    lease?: { token: number | undefined; isYielded: boolean } | undefined;
    parent?: boolean;
    step?: Record<string, unknown>;
    trace?: unknown;
  } = {},
): FrameSpec {
  const execution = {
    ...rootFacts,
    executionId: over.parent === true ? "e-child" : "e-root",
    ...(over.parent === true ? { parent: { execution: rootFacts, step: {} } } : {}),
    ...(over.lease === undefined ? {} : { lease: over.lease }),
  };
  return {
    execution,
    step: { nodeId: "n-1", visitNumber: 2, copyNumber: 3, ...over.step },
    ...(over.trace === undefined ? {} : { trace: over.trace }),
  } as never;
}

/** The one entry a call made inside a step wrote. */
async function loggedIn(spec: FrameSpec, mask: ObservabilityMask = plainMask()): Promise<LogEntry> {
  const { pipeline, written } = pipelineOf(mask);
  await runInFrame(spec, () => {
    pipeline.log({ level: LogLevel.Info, code: "c", message: "m" });
    return Promise.resolve();
  });
  expect(written).toHaveLength(1);
  return entryAt(written, 0);
}

afterEach(() => {
  otelSeam.activeTrace = undefined;
  otelSeam.contextOf = undefined;
  vi.restoreAllMocks();
});

describe("AC2: the step's place", () => {
  it("AC2: lease token only while the lease is held", async () => {
    expect((await loggedIn(frameOf({ lease: { token: 7, isYielded: false } }))).leaseToken).toBe(7);
    expect(
      (await loggedIn(frameOf({ lease: { token: 7, isYielded: true } }))).leaseToken,
    ).toBeUndefined();
    expect("leaseToken" in (await loggedIn(frameOf()))).toBe(false);
    expect(
      "leaseToken" in (await loggedIn(frameOf({ lease: { token: undefined, isYielded: false } }))),
    ).toBe(false);
  });

  it("AC2: the parent and the root execution, and none of the parent at the root", async () => {
    const child = await loggedIn(frameOf({ parent: true }));
    const root = await loggedIn(frameOf());

    expect(child).toMatchObject({ executionId: "e-child", parentExecutionId: "e-root" });
    expect(child.rootExecutionId).toBe("e-root");
    expect("parentExecutionId" in root).toBe(false);
  });

  it("AC2: the call and the item of a step, only when it has them", async () => {
    const withBoth = await loggedIn(frameOf({ step: { callId: "call-1", itemIndex: 0 } }));
    const without = await loggedIn(frameOf());

    expect(withBoth).toMatchObject({ callId: "call-1", itemIndex: 0 });
    expect("callId" in without).toBe(false);
    expect("itemIndex" in without).toBe(false);
  });

  it("AC2: a closed frame is no place: a call after the step wrote nothing of it", async () => {
    const { pipeline, written } = pipelineOf(plainMask());
    await runInFrame(frameOf(), () => {
      setImmediate(() => {
        pipeline.log({ level: LogLevel.Info, code: "late", message: "m" });
      });
      return Promise.resolve();
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(written).toHaveLength(1);
    expect("executionId" in entryAt(written, 0)).toBe(false);
  });

  it("AC2: the build id only of an attested build that has one", () => {
    const attested = pipelineOf(plainMask(), {
      build: { status: BuildStatus.Attested, buildId: "b-1" },
    });
    const noId = pipelineOf(plainMask(), { build: { status: BuildStatus.Attested } });
    const unattested = pipelineOf(plainMask(), {
      build: { status: BuildStatus.Unattested, buildId: "b-2" },
    });
    for (const one of [attested, noId, unattested])
      one.pipeline.log({ level: LogLevel.Info, code: "c", message: "m" });

    expect(attested.written[0]?.buildId).toBe("b-1");
    expect("buildId" in entryAt(noId.written, 0)).toBe(false);
    expect("buildId" in entryAt(unattested.written, 0)).toBe(false);
  });

  it("AC2: an entry about another execution keeps nothing of the step's place; the same one keeps it", async () => {
    const { pipeline, written } = pipelineOf(plainMask());
    const time = new Date();
    await runInFrame(frameOf(), () => {
      pipeline.writeFramework({
        level: LogLevel.Info,
        code: "other",
        message: "m",
        time,
        executionId: "e-else",
      });
      pipeline.writeFramework({
        level: LogLevel.Info,
        code: "same",
        message: "m",
        time,
        executionId: "e-root",
      });
      pipeline.writeFramework({ level: LogLevel.Info, code: "none", message: "m", time });
      pipeline.log({
        level: LogLevel.Info,
        code: "given",
        message: "m",
        given: { executionId: "e-else", workflow: "theirs" },
      });
      pipeline.log({
        level: LogLevel.Info,
        code: "given-same",
        message: "m",
        given: { executionId: "e-root" },
      });
      return Promise.resolve();
    });
    const byCode = (code: string): LogEntry =>
      entryAt(
        written,
        written.findIndex((one) => one.code === code),
      );

    expect(byCode("other")).toMatchObject({ executionId: "e-else" });
    expect("workflow" in byCode("other")).toBe(false);
    expect(byCode("same")).toMatchObject({ executionId: "e-root", workflow: "wf" });
    expect(byCode("none")).toMatchObject({ workflow: "wf" });
    expect(byCode("given")).toMatchObject({ executionId: "e-else", workflow: "theirs" });
    expect("nodeId" in byCode("given")).toBe(false);
    expect(byCode("given-same")).toMatchObject({ executionId: "e-root", nodeId: "n-1" });
  });
});

describe("AC2: the trace of a call", () => {
  const traceIn = (trace: unknown): Promise<LogEntry> => loggedIn(frameOf({ trace }));

  it("AC2: a W3C trace is taken, even one that starts or ends with zeros", async () => {
    for (const traceId of ["1" + "0".repeat(31), "0" + "f".repeat(31), GOOD_TRACE.traceId]) {
      const entry = await traceIn({ ...GOOD_TRACE, traceId });
      expect(entry.traceId).toBe(traceId);
    }
    for (const spanId of ["1" + "0".repeat(15), "0" + "f".repeat(15)]) {
      const entry = await traceIn({ ...GOOD_TRACE, spanId });
      expect(entry.spanId).toBe(spanId);
    }
  });

  it("AC2: what is no W3C trace is dropped: wrong length or digits, junk around, all zeros", async () => {
    const bad = [
      { ...GOOD_TRACE, traceId: "a".repeat(31) },
      { ...GOOD_TRACE, traceId: "z".repeat(2) + "a".repeat(32) },
      { ...GOOD_TRACE, traceId: "a".repeat(32) + "zz" },
      { ...GOOD_TRACE, traceId: "A".repeat(32) },
      { ...GOOD_TRACE, traceId: "0".repeat(32) },
      { ...GOOD_TRACE, spanId: "b".repeat(15) },
      { ...GOOD_TRACE, spanId: "zz" + "b".repeat(16) },
      { ...GOOD_TRACE, spanId: "b".repeat(16) + "zz" },
      { ...GOOD_TRACE, spanId: "B".repeat(16) },
      { ...GOOD_TRACE, spanId: "0".repeat(16) },
    ];
    for (const trace of bad) expect("traceId" in (await traceIn(trace))).toBe(false);
  });

  it("AC2: the active span stands in where the step has no trace of its own", async () => {
    otelSeam.activeTrace = () => GOOD_TRACE;

    expect((await traceIn(undefined)).traceId).toBe(GOOD_TRACE.traceId);
    otelSeam.activeTrace = () => ({ ...GOOD_TRACE, traceId: "0".repeat(32) });
    expect("traceId" in (await traceIn(undefined))).toBe(false);
    otelSeam.activeTrace = undefined;
    expect("traceId" in (await traceIn(undefined))).toBe(false);
  });

  it("AC2: a different traceId with the same spanId counts as a span opened inside the frame", async () => {
    const inside = { ...GOOD_TRACE, traceId: "c".repeat(32) };
    otelSeam.activeTrace = () => inside;
    const spec = {
      ...frameOf({ trace: undefined }),
      activeAtOpen: GOOD_TRACE,
    } as FrameSpec;

    const entry = await loggedIn(spec);
    expect(entry.traceId).toBe(inside.traceId);
  });
});

describe("AC2: call-site sensitive values and missing workflow rules", () => {
  it("AC2: builds a sensitive set from tenant and execution contexts inside a frame, none outside", async () => {
    class SensitiveExecutionContext extends ExecutionContext {
      @Text({ optional: true, sensitive: PiiAction.mask() })
      userId?: string;
    }
    const application = { instanceId: "i-1" } as ApplicationContext;
    const parts = {
      clock: new VirtualClock(),
      application,
      mask: plainMask(),
      contexts: {
        application,
        tenantContext: TenantContext,
        executionContext: SensitiveExecutionContext,
      },
      fieldKey: "k",
    };

    expect(callSiteOf(parts).sensitive).toBeUndefined();

    const spec = {
      ...frameOf(),
      execution: {
        ...rootFacts,
        values: { userId: "usr-secret-99" },
      },
    } as never;
    const site = await runInFrame(spec, () => Promise.resolve(callSiteOf(parts)));
    expect(site.sensitive?.maskNow("for usr-secret-99")).not.toContain("usr-secret-99");
  });

  it("AC2: tolerates rulesOf returning undefined for a workflow in the frame", async () => {
    const written: LogEntry[] = [];
    class Keeping extends Logger {
      write(entry: LogEntry): void {
        written.push(entry);
      }
    }
    const application = { instanceId: "i-1" } as ApplicationContext;
    const pipeline = new LogPipeline();
    pipeline.bind({
      logger: new Keeping(),
      clock: new VirtualClock(),
      application,
      mask: plainMask(),
      contexts: { application, tenantContext: TenantContext, executionContext: ExecutionContext },
      rulesOf: () => undefined,
      fieldKey: "k",
    });

    await runInFrame(frameOf(), () => {
      pipeline.log({ level: LogLevel.Info, code: "c", message: "hello" });
      return Promise.resolve();
    });

    expect(written).toHaveLength(1);
    expect(entryAt(written, 0).message).toBe("hello");
  });
});

describe("AC2: values as attributes", () => {
  it("AC2: an error's code is a string or a number, nothing else", () => {
    const named = (code: unknown): unknown =>
      attributeValueOf(Object.assign(new Error("x"), { code }));

    expect(named("E_X")).toEqual({ name: "Error", message: "x", code: "E_X" });
    expect(named(404)).toEqual({ name: "Error", message: "x", code: 404 });
    expect(named(0)).toEqual({ name: "Error", message: "x", code: 0 });
    expect(named(true)).toEqual({ name: "Error", message: "x" });
    expect(named({ a: 1 })).toEqual({ name: "Error", message: "x" });
    expect(named(undefined)).toEqual({ name: "Error", message: "x" });
  });

  it("AC2: the walk is cut at 32 levels, not 31 and not 33", () => {
    const nested = (levels: number): unknown => {
      let value: unknown = { end: true };
      for (let n = 1; n < levels; n += 1) value = { next: value };
      return value;
    };

    expect(JSON.stringify(attributeValueOf(nested(32)))).not.toContain("too deep");
    expect(JSON.stringify(attributeValueOf(nested(33)))).toContain("[too deep]");
    expect(JSON.stringify(attributeValueOf(nested(33))).match(/next/g)).toHaveLength(32);
  });

  it("AC2: only an object is the attributes of a call", () => {
    for (const raw of ["text", 5, null, undefined, ["a"], true])
      expect(attributesOf(raw)).toBeUndefined();
    expect(attributesOf({ a: 1 })).toEqual({ a: 1 });
    expect(payloadOf("m", ["a"])).toStrictEqual({ message: "m" });
    expect(payloadOf("m", undefined)).toStrictEqual({ message: "m" });
    expect(payloadOf("m", { a: 1 })).toStrictEqual({ message: "m", attributes: { a: 1 } });
  });

  it("AC2: the failed payload's text is fixed and keeps only the fact of attributes", () => {
    expect(MASK_FAILED).toBe("<masked: the PII mask failed>");
    expect(failedPayload({ message: "m" })).toStrictEqual({ message: MASK_FAILED });
    expect(failedPayload({ message: "m", attributes: { a: 1 } })).toStrictEqual({
      message: MASK_FAILED,
      attributes: { maskedError: MASK_FAILED },
    });
  });
});

describe("AC2: what a mask answers", () => {
  const asked = { message: "m", attributes: { a: "x" } };
  const answering = (answer: unknown): MaskableNowMask => ({
    ...plainMask(),
    valueNow: () => answer,
  });
  type MaskableNowMask = ObservabilityMask & { valueNow: (value: unknown) => unknown };
  const FAILED = failedPayload(asked);

  it("AC2: an answer of the wrong shape is MASK_FAILED, sync and async", async () => {
    const wrong = [
      null,
      "text",
      7,
      { attributes: { a: "x" } },
      { message: 5, attributes: { a: "x" } },
      { message: "m" },
      { message: "m", attributes: null },
      { message: "m", attributes: "x" },
      { message: "m", attributes: ["x"] },
    ];
    for (const answer of wrong) {
      expect(maskedNow(answering(answer), undefined, asked)).toStrictEqual(FAILED);
      const later = { ...plainMask(), value: () => Promise.resolve(answer) };
      expect(await maskedLater(later, undefined, asked)).toStrictEqual(FAILED);
    }
  });

  it("AC2: a good answer stands, with attributes only when asked with them", async () => {
    expect(
      maskedNow(answering({ message: "k", attributes: { a: "y" } }), undefined, asked),
    ).toStrictEqual({
      message: "k",
      attributes: { a: "y" },
    });
    expect(
      maskedNow(answering({ message: "k", attributes: { a: "y" } }), undefined, { message: "m" }),
    ).toStrictEqual({
      message: "k",
    });
  });

  it("AC2: a mask that throws is MASK_FAILED", async () => {
    const throwing: MaskableNowMask = {
      ...plainMask(),
      valueNow: () => {
        throw new Error("down");
      },
    };

    expect(maskedNow(throwing, undefined, asked)).toStrictEqual(FAILED);
  });

  it("AC2: a mask is asked for exactly the payload: no attributes key when there are none", async () => {
    const seen: unknown[] = [];
    maskedNow(plainMask(seen) as MaskableNowMask, undefined, { message: "m" });
    await maskedLater(plainMask(seen), undefined, { message: "m" });

    expect(seen).toStrictEqual([{ message: "m" }, { message: "m" }]);
  });

  it("AC2: only a sync mask with its fast path is maskable", () => {
    expect(isMaskable(plainMask())).toBe(true);
    expect(isMaskable({ ...plainMask(), valueNow: undefined })).toBe(false);
    expect(isMaskable({ ...plainMask(), isSyncOnly: false })).toBe(false);
  });

  it("AC2: masked keys that collide are kept apart, a null value is kept", async () => {
    const same: ObservabilityMask = {
      ...plainMask(),
      text: () => "k",
      value: (value) => Promise.resolve(typeof value === "string" ? "k" : value),
    };
    const payload = {
      message: "m",
      attributes: { a: 1, b: 2, c: 3, d: null, e: [null, { f: null }] },
    };
    const sync = maskedNow(same as MaskableNowMask, undefined, payload);
    const later = await maskedLater(same, undefined, payload);
    const expected = { k: 1, "k#2": 2, "k#3": 3, "k#4": null, "k#5": [null, { k: null }] };

    expect(sync.attributes).toEqual(expected);
    expect(later.attributes).toEqual(expected);
  });

  it("AC2: hiddenPayload masks message-only payloads, fails closed when hiding throws, and applies sensitive set", async () => {
    const hides = {
      named: (v: unknown) => v,
      known: () => (v: unknown) => (typeof v === "string" ? v.replace("secret", "<masked>") : v),
    };
    expect(hiddenPayload({ message: "a secret" }, hides)).toStrictEqual({ message: "a <masked>" });
    expect(
      hiddenPayload(
        { message: "a secret", attributes: { x: "secret" } },
        {
          named: () => {
            throw new Error("boom");
          },
          known: () => (v) => v,
        },
      ),
    ).toStrictEqual(failedPayload({ message: "a secret", attributes: { x: "secret" } }));

    const mask = plainMask();
    if (!isMaskable(mask)) throw new Error("expected sync mask");
    const sensitive = new PiiPolicySet([], "k").withValues([
      { value: "tok-secret-42", label: "user-id", action: PiiAction.mask() },
    ]);
    expect(maskedNow(mask, sensitive, { message: "id tok-secret-42" })).toStrictEqual({
      message: "id <user-id>",
    });
    expect(await maskedLater(mask, sensitive, { message: "id tok-secret-42" })).toStrictEqual({
      message: "id <user-id>",
    });
  });
});

describe("AC2: the pipeline's listeners", () => {
  it("AC2: an entry that is masked leaves no listener on the stop and no timer", async () => {
    const clock = new VirtualClock();
    const signals: AbortSignal[] = [];
    const sleep = clock.sleep.bind(clock);
    vi.spyOn(clock, "sleep").mockImplementation((delay, signal) => {
      if (signal !== undefined) signals.push(signal);
      return sleep(delay, signal);
    });
    const deadline = new AbortController();
    const add = vi.spyOn(AbortSignal.prototype, "addEventListener");
    const slow: ObservabilityMask = { ...plainMask(), isSyncOnly: false };
    const { pipeline, written } = pipelineOf(slow, { clock });
    pipeline.log({ level: LogLevel.Info, code: "c", message: "m" });
    await pipeline.settled();
    const stops = add.mock.contexts.filter((one): one is AbortSignal => one instanceof AbortSignal);

    expect(written).toHaveLength(1);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    for (const signal of stops) expect(getEventListeners(signal, "abort")).toHaveLength(0);
    await pipeline.close(deadline.signal);
    expect(getEventListeners(deadline.signal, "abort")).toHaveLength(0);
  });

  it("AC2: a stop that has not ended leaves the entries after the close alone", async () => {
    const stuck: ObservabilityMask = {
      ...plainMask(),
      isSyncOnly: false,
      value: () => new Promise<unknown>(() => undefined),
    };
    const { pipeline, written } = pipelineOf(stuck);
    const deadline = new AbortController();
    await pipeline.close(deadline.signal);
    deadline.abort();
    pipeline.log({ level: LogLevel.Info, code: "c", message: "m" });
    await Promise.resolve();
    await Promise.resolve();

    expect(written).toEqual([]);
  });

  it("AC2: writeFramework masks an entry when line masks are given", async () => {
    const { pipeline, written } = pipelineOf(plainMask());
    pipeline.writeFramework(
      { level: LogLevel.Info, code: "fw", message: "raw secret", time: new Date(0) },
      [
        {
          value: (text) => Promise.resolve(String(text).replace("secret", "<masked>")),
          text: (message) => message.replace("secret", "<masked>"),
          detectorTimeout: ms(1000),
        },
      ],
    );
    await pipeline.settled();

    expect(written).toHaveLength(1);
    expect(entryAt(written, 0).message).toBe("raw <masked>");
  });

  it("AC2: pauses an async mask after a late MASK_FAILED answer so the next entry does not ask it again", async () => {
    const clock = new VirtualClock();
    const calls: unknown[] = [];
    const slow: ObservabilityMask = {
      ...plainMask(),
      isSyncOnly: false,
      detectorTimeout: ms(1000),
      value: async (value) => {
        calls.push(value);
        await clock.advance(ms(1000));
        return { message: MASK_FAILED };
      },
    };
    const { pipeline, written } = pipelineOf(slow, { clock });

    pipeline.log({ level: LogLevel.Info, code: "c1", message: "first" });
    await pipeline.settled();
    pipeline.log({ level: LogLevel.Info, code: "c2", message: "second" });
    await pipeline.settled();

    expect(calls).toHaveLength(1);
    expect(written.map((entry) => entry.message)).toEqual([MASK_FAILED, MASK_FAILED]);
  });
});

describe("AC3: the OpenTelemetry bridge", () => {
  const entry = (over: Partial<LogEntry> = {}): LogEntry => ({
    level: LogLevel.Info,
    code: "c",
    message: "m",
    time: new Date(0),
    ...over,
  });
  const warnings = (): { messages: string[] } => {
    const messages: string[] = [];
    vi.spyOn(process, "emitWarning").mockImplementation(((message: string) => {
      messages.push(message);
    }) as never);
    return { messages };
  };
  const providerOf = (over: Record<string, unknown> = {}): OtelLoggerProvider => ({
    getLogger: () => ({ emit: () => undefined }),
    ...over,
  });

  it("AC3: only an object with a loggerProvider and no getLogger is an adapter", () => {
    expect(isLoggingAdapter({ loggerProvider: providerOf() })).toBe(true);
    expect(isLoggingAdapter(providerOf())).toBe(false);
    expect(
      isLoggingAdapter({
        loggerProvider: providerOf(),
        getLogger: () => ({ emit: () => undefined }),
      }),
    ).toBe(false);
    expect(isLoggingAdapter({} as never)).toBe(false);
  });

  it("AC3: no attribute of the record is undefined, the framework's keys stand over the entry's own", () => {
    const record = otelRecordOf(
      entry({ instanceId: "i", attributes: { a: 1, "agboss.log.code": "mine" } }),
    );

    expect(record.attributes).toStrictEqual({
      a: 1,
      "agboss.log.code": "c",
      "service.instance.id": "i",
    });
  });

  it("AC3: the record is in the span's context only with a trace id and a span id", () => {
    const seen: unknown[] = [];
    otelSeam.contextOf = (trace) => {
      seen.push(trace);
      return { ctx: trace.traceId } as never;
    };

    expect(otelRecordOf(entry({ traceId: "t".repeat(32) })).context).toBeUndefined();
    expect(otelRecordOf(entry({ spanId: "s".repeat(16) })).context).toBeUndefined();
    expect("context" in otelRecordOf(entry())).toBe(false);
    expect(seen).toEqual([]);
    const full = otelRecordOf(
      entry({ traceId: "t".repeat(32), spanId: "s".repeat(16), traceFlags: 3 }),
    );
    otelRecordOf(entry({ traceId: "t".repeat(32), spanId: "s".repeat(16), traceFlags: 0 }));
    otelRecordOf(entry({ traceId: "t".repeat(32), spanId: "s".repeat(16) }));

    expect(full.context).toEqual({ ctx: "t".repeat(32) });
    expect(seen.map((one) => (one as { traceFlags: number }).traceFlags)).toEqual([3, 0, 1]);
  });

  it("AC3: with no context seam the record has none and nothing throws", () => {
    expect(
      "context" in otelRecordOf(entry({ traceId: "t".repeat(32), spanId: "s".repeat(16) })),
    ).toBe(false);
  });

  it("AC3: a provider that throws is told to the process once, naming the entry", () => {
    const { messages } = warnings();
    const sink = new OtelLogSink(
      providerOf({
        getLogger: () => ({
          emit: () => {
            throw new TypeError("down");
          },
        }),
      }),
      "1",
    );
    sink.emit(entry({ code: "order.checked" }));
    sink.emit(entry({ code: "again" }));

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('threw TypeError on emitting "order.checked"');
  });

  it("AC3: a provider with no forceFlush flushes without a word; one that throws is told once", async () => {
    const quiet = warnings();
    await new OtelLogSink(providerOf(), "1").flush();
    expect(quiet.messages).toEqual([]);

    const throwing = providerOf({
      forceFlush: () => Promise.reject(new RangeError("down")),
    });
    await new OtelLogSink(throwing, "1").flush();
    expect(quiet.messages).toHaveLength(1);
    expect(quiet.messages[0]).toContain("threw RangeError on forceFlush");
  });

  it("AC3: an adapter with no shutdown closes quietly; one that throws is told; a caller's provider is never shut down", async () => {
    const { messages } = warnings();
    await new OtelLogSink({ loggerProvider: providerOf() }, "1").close();
    expect(messages).toEqual([]);

    const shutdown = vi.fn(() => Promise.reject(new Error("down")));
    await new OtelLogSink({ loggerProvider: providerOf(), shutdown }, "1").close();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("threw Error on shutdown");

    const callers = vi.fn();
    await new OtelLogSink(providerOf({ shutdown: callers }), "1").close();
    expect(callers).not.toHaveBeenCalled();
  });
});

describe("AC1: the step logger's pieces", () => {
  it("AC1: every level writes its own entry with the code and the attributes", () => {
    const { pipeline, written } = pipelineOf(plainMask());
    const log = new StepLogger(pipeline);
    log.debug("d", "m", { a: 1 });
    log.info("i", "m");
    log.warn("w", "m");
    log.error("e", "m");

    expect(written.map((one) => [one.level, one.code])).toEqual([
      [LogLevel.Debug, "d"],
      [LogLevel.Info, "i"],
      [LogLevel.Warn, "w"],
      [LogLevel.Error, "e"],
    ]);
    expect(entryAt(written, 0).attributes).toEqual({ a: 1 });
  });

  it("AC1: outside an application every call is a silent no-op", () => {
    expect(Object.keys(STEP_LOGGER_OUTSIDE_APPLICATION).sort()).toEqual([
      "debug",
      "error",
      "info",
      "warn",
    ]);
    expect(Object.isFrozen(STEP_LOGGER_OUTSIDE_APPLICATION)).toBe(true);
    expect(() => {
      STEP_LOGGER_OUTSIDE_APPLICATION.debug();
    }).not.toThrow();
  });
});

describe("AC2: the detector's bound", () => {
  const setOf = (...metas: Record<string, unknown>[]): PiiPolicySetType =>
    ({ policies: metas.map((meta) => ({ meta })) }) as never;
  const custom = (timeout?: number): Record<string, unknown> => ({
    action: {},
    ...(timeout === undefined ? {} : { timeout }),
  });

  it("AC2: five seconds without a custom detector or without its own timeout", () => {
    expect(detectorTimeoutOf(setOf())).toBe(5000);
    expect(detectorTimeoutOf(setOf({ rules: [] }))).toBe(5000);
    expect(detectorTimeoutOf(setOf(custom()))).toBe(5000);
  });

  it("AC2: the largest timeout of the custom detectors; a declarative policy counts for nothing", () => {
    expect(detectorTimeoutOf(setOf(custom(200)))).toBe(200);
    expect(detectorTimeoutOf(setOf(custom(200), custom(9000), custom()))).toBe(9000);
    expect(detectorTimeoutOf(setOf({ rules: [] }, custom(200)))).toBe(200);
  });
});

describe("AC1: the GCP record", () => {
  it("AC1: a span id only where the entry has one", () => {
    const base = { level: LogLevel.Info, code: "c", message: "m", time: new Date(0) };
    const withSpan = jsonRecordOf(
      { ...base, traceId: "t".repeat(32), spanId: "s".repeat(16) },
      { dialect: "gcp" },
    );
    const noSpan = jsonRecordOf({ ...base, traceId: "t".repeat(32) }, { dialect: "gcp" });

    expect(withSpan["logging.googleapis.com/spanId"]).toBe("s".repeat(16));
    expect("logging.googleapis.com/spanId" in noSpan).toBe(false);
  });
});
