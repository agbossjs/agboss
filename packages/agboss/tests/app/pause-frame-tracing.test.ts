/**
 * #1611 — the frame rebuilt for a pause (what a poll, a notice hook, a resend or a reply interpreter runs
 * in) carries the application's tracing and the trace of the step that paused: the spans these calls make
 * are real ones, masked like the step's, nested under the pausing step's span.
 */
import { describe, expect, it, vi } from "vitest";
import { pauseFrameOf, type PauseTree } from "../../src/app/pause-frame.js";
import { DEFAULT_TENANT } from "../../src/flow/context/context-values.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";

vi.mock("../../src/app/own-deps.js", () => ({ ownDepsOf: (deps: unknown) => deps }));
vi.mock("../../src/flow/runtime/workflow-keys.js", () => ({
  workflowIdentityOf: () => ({ name: "w", version: "1", type: Object, configHash: "h" }),
  nodeRecordIn: () => ({ name: "n", kind: "agent" }),
}));

const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const emitter = { span: vi.fn(), bind: vi.fn() };
const tree: PauseTree = {
  contexts: { tenant: DEFAULT_TENANT, execution: {} },
  ownerId: undefined,
  startedVersion: "1",
};
const depsOf = (tracing: unknown) =>
  ({ graph: { nodes: new Map(), type: Object }, tracing, contexts: undefined }) as never;
const frameOf = (pause: PauseRecord, tracing: unknown) =>
  pauseFrameOf(depsOf(tracing), pause, tree);

describe("#1611: a pause's frame traces", () => {
  it("has the application's emitter and the pausing step's span as its trace", () => {
    const frame = frameOf({ ...pauseOf("p-1"), traceparent: TRACEPARENT }, { emitter });

    expect(frame.execution.tracing).toBe(emitter);
    expect(frame.trace).toEqual({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: 1,
    });
  });

  it("an application with no tracerProvider, and a pause that kept no valid traceparent, add nothing", () => {
    expect(
      frameOf({ ...pauseOf("p-1"), traceparent: TRACEPARENT }, undefined).execution,
    ).not.toHaveProperty("tracing");
    expect(
      frameOf({ ...pauseOf("p-1"), traceparent: "garbage" }, { emitter }).trace,
    ).toBeUndefined();
    expect(frameOf(pauseOf("p-1"), { emitter }).trace).toBeUndefined();
  });
});
