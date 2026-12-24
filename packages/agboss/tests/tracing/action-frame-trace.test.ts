/**
 * An action's frame keeps the step's trace (#1611): what an A2A or MCP call made from the action
 * carries on is the step span's, not the root's.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  context,
  ROOT_CONTEXT,
  trace,
  type Context,
  type ContextManager,
} from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Idempotency } from "../../src/index.js";
import { currentFrame } from "../../src/flow/context/frame.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { OutboundCallBoundApplication } from "../app/fixtures/outbound-call-bound.application.js";
import { ChargeWorkflowStart, resetRuns } from "../app/fixtures/outbound-call.workflow.js";
import { resetGateway } from "../app/fixtures/payment-gateway.js";
import { execute } from "../helpers/flow.js";

/** What an OpenTelemetry SDK registers for `context.with` to hold across awaits. */
class StorageContextManager implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>();
  active(): Context {
    return this.storage.getStore() ?? ROOT_CONTEXT;
  }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    given: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.storage.run(given, () => fn.call(thisArg, ...args));
  }
  bind<T>(_context: Context, target: T): T {
    return target;
  }
  enable(): this {
    return this;
  }
  disable(): this {
    return this;
  }
}

beforeAll(() => {
  context.setGlobalContextManager(new StorageContextManager());
});
afterAll(() => {
  context.disable();
});
beforeEach(() => {
  resetGateway();
  resetRuns();
});

it("the frame an action's code runs in has the step span as its trace", async () => {
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())],
  });
  const seen: { frame?: string | undefined; active?: string | undefined } = {};
  const sendOnce: unknown = Reflect.get(Idempotency.prototype, "sendOnce");
  vi.spyOn(Idempotency.prototype, "sendOnce").mockImplementation(function (
    this: Idempotency,
    ...args
  ) {
    seen.frame = currentFrame()?.trace?.spanId;
    seen.active = trace.getActiveSpan()?.spanContext().spanId;
    return Reflect.apply(sendOnce as () => never, this, args) as ReturnType<
      Idempotency["sendOnce"]
    >;
  });
  const app = await createTestAppWith(OutboundCallBoundApplication, { tracerProvider: provider });
  await execute(app, ChargeWorkflowStart, { text: "order-7" });
  await app.close();
  vi.restoreAllMocks();

  expect(seen.active).toBeDefined();
  expect(seen.frame).toBe(seen.active);
});
