/** #1611 review M-4: without a tracer, two calls of one name in one step are two spans, so two `traceparent`s. */
import { describe, expect, it } from "vitest";
import { runInFrame } from "../../src/flow/context/frame.js";
import { withSpan } from "../../src/tracing/internal-spans.js";
import { spanIdOfStep } from "../../src/tracing/w3c-trace-context.js";
import { testFrame } from "../helpers/frame.js";

const call = (name: string) =>
  withSpan({ name, operation: "outbound", kind: "client" }, (handle) =>
    Promise.resolve(handle.traceparent),
  );

describe("M-4: the span ids of a step's calls", () => {
  it("two calls of the same name in one step carry different traceparents; the first keeps the step-and-name id", async () => {
    const frame = testFrame();

    const [first, second, third] = await runInFrame(frame, async () => [
      await call("outbound.stripe.charge"),
      await call("outbound.stripe.charge"),
      await call("outbound.stripe.charge"),
    ]);

    expect(new Set([first, second, third]).size).toBe(3);
    expect(first).toContain(spanIdOfStep(frame.step.idempotencyKey, "outbound.stripe.charge"));
  });

  it("calls of other names, and of another step, are counted on their own", async () => {
    const frame = testFrame();
    const other = testFrame();

    const [a, b] = await runInFrame(frame, async () => [await call("a"), await call("b")]);
    const again = await runInFrame(other, () => call("a"));

    expect(a).not.toBe(b);
    expect(a).toContain(spanIdOfStep(frame.step.idempotencyKey, "a"));
    expect(again).toContain(spanIdOfStep(other.step.idempotencyKey, "a"));
  });
});
