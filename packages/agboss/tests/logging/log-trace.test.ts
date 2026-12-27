/**
 * #1609: the span a log entry belongs to, in every kind of step: the span the step's code opened itself, else
 * the step's own — a parallel branch's too, whose span is not the active one — and none where nothing traces:
 * an id derived for a call's `traceparent` names no span anybody recorded.
 */
import { context, trace } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { buildApplication } from "../../src/application/create-app.js";
import type { Class } from "../../src/components/injection.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { currentFrame, runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import type { FrameTrace } from "../../src/flow/context/frame-trace.js";
import {
  Action,
  DecidedBy,
  ExecutionStatus,
  Router,
  StepLogger,
  Ttl,
  Workflow,
  listOf,
} from "../../src/index.js";
import type { LogEntry } from "../../src/infrastructure/logger.js";
import { traceOf } from "../../src/logging/call-site.js";
import { otelSeam } from "../../src/logging/otel-logs.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { traceIdOfRoot } from "../../src/tracing/w3c-trace-context.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { testFrame } from "../helpers/frame.js";
import { execute, onStart, toAction } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { installAlsContext } from "./als-context.helper.js";
import { LoggingAction, LoggingFinish, LoggingStart, script } from "./logging.fixture.js";

const tracer = new BasicTracerProvider().getTracer("the-application");
/** The id of the span the code of a step opened itself. */
let own: string | undefined;

/** Logs once in the step's own span and once inside a span the code opens. */
function logTwice(log: StepLogger, step: string): void {
  log.info(`${step}.plain`, "in the step's span");
  const span = tracer.startSpan("own", {}, context.active());
  own = span.spanContext().spanId;
  context.with(trace.setSpan(context.active(), span), () => {
    log.info(`${step}.own`, "in a span of the code");
  });
  span.end();
}

@Router({
  name: "logging-router",
  description: "Logs and goes on",
  decidedBy: DecidedBy.Code,
  input: { message: WorkflowStartTextDto },
  routes: [LoggingAction, () => OtherAction],
  deps: [StepLogger],
})
class LoggingRouter {
  constructor(private readonly log: StepLogger) {}
  route(): Class {
    logTwice(this.log, "router");
    return LoggingAction;
  }
}

@Action({
  timeout: seconds(30),
  name: "other-action",
  description: "Logs in the other branch",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [StepLogger],
})
class OtherAction {
  constructor(private readonly log: StepLogger) {}
  execute(): WorkflowFinishTextDto {
    logTwice(this.log, "other");
    return { text: "other" };
  }
}

const ran = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { actions: { timeout: seconds(30) } },
} as const;

@Workflow({
  ...ran,
  name: "routed-workflow",
  flow: [
    onStart(LoggingStart)
      .toRouter(LoggingRouter)
      .onRoute(toAction(LoggingAction).toFinish(LoggingFinish))
      .onRoute(toAction(OtherAction).toFinish(LoggingFinish)),
  ],
})
class RoutedWorkflow {}

/** Reads both branches' end and finishes. */
@Action({
  timeout: seconds(30),
  name: "last-action",
  description: "Ends the run after both branches",
  effect: "read-only",
  input: { answers: listOf(WorkflowFinishTextDto) },
  output: WorkflowFinishTextDto,
})
class LastAction {
  execute(): WorkflowFinishTextDto {
    return { text: "done" };
  }
}

@Workflow({
  ...ran,
  name: "parallel-workflow",
  flow: [
    onStart(LoggingStart)
      .inParallel([toAction(LoggingAction), toAction(OtherAction)])
      .join()
      .toAction(LastAction)
      .toFinish(LoggingFinish),
  ],
})
class ParallelWorkflow {}

/** Runs `workflow` once, traced or not; the names of the spans it exported by their id. */
async function run(workflow: Class, isTraced: boolean): Promise<ReadonlyMap<string, string>> {
  @Application({
    name: "log-trace-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [workflow],
    budgets: TEST_BUDGETS,
    providers: [RecordingLogger],
  })
  class LogTraceApplication {}
  const exporter = new InMemorySpanExporter();
  const tracerProvider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const { app } = await buildApplication(
    await applicationOf(LogTraceApplication),
    isTraced ? { tracerProvider } : {},
    { clock: new VirtualClock() },
  );
  const result = await execute(app, LoggingStart, { text: "hi" });
  await app.close();
  expect(result.status).toBe(ExecutionStatus.Finished);
  return new Map(exporter.getFinishedSpans().map((span) => [span.spanContext().spanId, span.name]));
}

const entryOf = (code: string): LogEntry => {
  const entry = logged.find((one) => one.code === code);
  if (entry === undefined) throw new Error(`no entry ${code}`);
  return entry;
};

let remove = (): void => undefined;
beforeAll(() => {
  remove = installAlsContext();
});
afterAll(() => {
  remove();
});
beforeEach(() => {
  resetLogged();
  own = undefined;
  script.run = () => undefined;
});

describe("the span an entry belongs to, in an application", () => {
  it("a router's entry: its step's span, and the span its code opened inside that one", async () => {
    const spans = await run(RoutedWorkflow, true);

    expect(spans.get(entryOf("router.plain").spanId ?? "")).toBe("logging-router");
    expect(own).toBeDefined();
    expect(entryOf("router.own").spanId).toBe(own);
    expect(entryOf("router.own").traceId).toBe(entryOf("router.plain").traceId);
  });

  it("without a tracer the step has no span: none is named, but the one the code opened is", async () => {
    await run(RoutedWorkflow, false);

    expect(entryOf("router.plain")).not.toHaveProperty("traceId");
    expect(entryOf("router.plain")).not.toHaveProperty("spanId");
    expect(entryOf("router.own").spanId).toBe(own);
  });

  it("a parallel branch's entry belongs to the branch's own span", async () => {
    const plain: { spanId?: string | undefined } = {};
    script.run = (log) => {
      log.info("first.plain", "in the first branch");
      plain.spanId = currentFrame()?.trace?.spanId;
    };
    const spans = await run(ParallelWorkflow, true);

    expect(entryOf("first.plain").spanId).toBe(plain.spanId);
    expect(spans.get(entryOf("first.plain").spanId ?? "")).toContain("logging-action");
    expect(spans.get(entryOf("other.plain").spanId ?? "")).toContain("other-action");
    expect(entryOf("other.own").spanId).toBe(own);
  });
});

describe("the span an entry belongs to, by its frame", () => {
  const traceNamed = (digit: string): FrameTrace => ({
    traceId: digit.repeat(32),
    spanId: digit.repeat(16),
    traceFlags: 1,
  });
  const [step, outer, inner] = [traceNamed("a"), traceNamed("b"), traceNamed("c")];

  afterEach(() => {
    otelSeam.activeTrace = undefined;
  });

  /** What an entry is stamped with in a frame of `trace` opened under `atOpen`, `atCall` active at the call. */
  async function stamped(
    given: FrameTrace | undefined,
    atOpen: FrameTrace | undefined,
    atCall: FrameTrace | undefined,
  ): Promise<unknown> {
    otelSeam.activeTrace = () => atOpen;
    const spec = { ...testFrame(), trace: given } satisfies FrameSpec;
    return runInFrame(spec, () => {
      otelSeam.activeTrace = () => atCall;
      const frame = currentFrame();
      if (frame === undefined) throw new Error("no frame");
      return Promise.resolve(traceOf(frame));
    });
  }

  it("a span opened in the frame wins; the one active before the frame opened never does", async () => {
    expect(await stamped(step, outer, inner)).toEqual(inner);
    expect(await stamped(step, undefined, inner)).toEqual(inner);
    expect(await stamped(step, outer, outer)).toEqual(step);
    expect(await stamped(step, outer, { ...outer })).toEqual(step);
    expect(await stamped(step, outer, undefined)).toEqual(step);
    expect(await stamped(step, outer, { ...outer, spanId: inner.spanId })).toEqual({
      ...outer,
      spanId: inner.spanId,
    });
    expect(await stamped(step, outer, { ...outer, traceId: inner.traceId })).toEqual({
      ...outer,
      traceId: inner.traceId,
    });
  });

  it("a step without a span of its own is in the active one, and a derived id is no span", async () => {
    const derived = {
      ...step,
      traceId: traceIdOfRoot(testFrame().execution.executionId),
    };

    expect(await stamped(undefined, outer, outer)).toEqual(outer);
    expect(await stamped(derived, outer, outer)).toEqual(outer);
    expect(await stamped(derived, undefined, undefined)).toEqual({});
  });
});
