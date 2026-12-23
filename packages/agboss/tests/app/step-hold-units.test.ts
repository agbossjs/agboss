/**
 * #1763 — a hold a step met (a sealed value no key opens) is nobody's to handle: the frame keeps it whoever catches
 * it, and a tool, a tool interceptor and a side path's routing throw it on instead of reading it as their own failure.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { holdErrorOf } from "../../src/app/hold-reason.js";
import { isNoHandlerRecord } from "../../src/core/error-families/hand-over.js";
import { errorRecordOf } from "../../src/core/error-record.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { heldEndOf } from "../../src/flow/context/frame-hold.js";
import { currentFrame, runInFrame } from "../../src/flow/context/frame.js";
import { assertStepNotHeld, keepStepHold } from "../../src/flow/context/step-hold.js";
import { HeldStepError } from "../../src/flow/runtime/hold-errors.js";
import { called } from "../../src/graph/agent-loop/tool-hook-parts.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import type { RuntimeToolInterceptor } from "../../src/tool-interceptors/runtime.js";
import { defineTool } from "../../src/tools/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { inTestFrame, testFrame } from "../helpers/frame.js";

const unseal = () => new CheckpointUnsealError({ reason: UnsealReason.KeyLost });
/** A step's work that met the hold and went on as if nothing was. */
const swallowing = (error: Error) => (): Promise<string> => {
  keepStepHold(error);
  return Promise.resolve("paid elsewhere");
};
const LIVE = new AbortController().signal;

describe("#1763: which errors are a hold", () => {
  it("an unseal error and a held step, wrapped or gathered; nothing else", () => {
    const lost = unseal();
    const held = new HeldStepError(HoldReason.RequiredInputMissing, "held");

    expect(holdErrorOf(lost)).toBe(lost);
    expect(holdErrorOf(new Error("wrapped", { cause: lost }))).toBe(lost);
    expect(holdErrorOf(new AggregateError([new Error("one"), held]))).toBe(held);
    expect(holdErrorOf(new Error("plain"))).toBeUndefined();
    expect(holdErrorOf(undefined)).toBeUndefined();
  });

  it("no side path routes its record", () => {
    expect(isNoHandlerRecord(errorRecordOf(unseal()))).toBe(true);
  });
});

describe("#1763: what a frame keeps of a hold", () => {
  it("a step that swallowed it, or threw another error instead, ends with it", async () => {
    const lost = unseal();

    await expect(inTestFrame(swallowing(lost))).rejects.toBe(lost);
    await expect(
      inTestFrame(() => {
        keepStepHold(lost);
        return Promise.reject(new Error("its own"));
      }),
    ).rejects.toBe(lost);
  });

  it("the first one is kept, and refuses whatever the step asks next", async () => {
    const first = unseal();

    await expect(
      inTestFrame(() => {
        assertStepNotHeld();
        keepStepHold(first);
        keepStepHold(unseal());
        expect(assertStepNotHeld).toThrow(first);
        return Promise.resolve();
      }),
    ).rejects.toBe(first);
  });

  it("a frame opened inside the step, of the same tree, shares it; one of another tree does not", async () => {
    const lost = unseal();
    const spec = testFrame();
    const other = { ...spec, execution: { ...spec.execution, executionId: "another-tree" } };

    await expect(
      runInFrame(spec, async () => {
        await runInFrame(other, swallowing(lost)).catch(() => undefined);
        assertStepNotHeld();
        await runInFrame(spec, swallowing(lost)).catch(() => undefined);
        expect(currentFrame()?.hold.error).toBe(lost);
      }),
    ).rejects.toBe(lost);
  });

  it("outside a step nothing is kept and nothing refused", () => {
    keepStepHold(unseal());

    expect(assertStepNotHeld).not.toThrow();
  });

  it("a hand-over and an aborted execution end their own way; so does a step that met no hold", () => {
    const hold = { error: unseal() };
    const own = new Error("its own");
    const handedOver = new ExecutionLeaseLostError({ rootExecutionId: "r" });

    expect(heldEndOf(hold, own, LIVE)).toBe(hold.error);
    expect(heldEndOf(hold, handedOver, LIVE)).toBe(handedOver);
    expect(heldEndOf(hold, own, AbortSignal.abort())).toBe(own);
    expect(heldEndOf({}, own, LIVE)).toBe(own);
  });
});

describe("#1763: a hold met by a tool", () => {
  it("is thrown on, never given to the model as the tool's error", async () => {
    const lost = unseal();
    const tool = defineTool({
      name: "pay",
      description: "Pays",
      input: z.object({}),
      output: z.boolean(),
      run: () => Promise.reject(new Error("the payment failed", { cause: lost })),
    });

    await expect(
      tool.invoke({}, { signal: LIVE, reportCost: () => undefined }),
    ).rejects.toMatchObject({ cause: lost });
  });

  it("is thrown on by an interceptor as it is, not as the interceptor's failure", async () => {
    const lost = unseal();

    await expect(
      called(asFixture<RuntimeToolInterceptor>({ name: "audit" }), () => Promise.reject(lost)),
    ).rejects.toBe(lost);
  });
});
