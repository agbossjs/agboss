// #1459: `effect` is required on @Tool and @Action, `readOnly` is gone, and a reason belongs to
// "at-least-once" alone.
import { describe, expectTypeOf, it } from "vitest";
import { Tool } from "../../src/components/decorators.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { Action } from "../../src/flow/decorators/action.js";
import type { StepEffectOptions } from "../../src/components/step-effect.js";

const base = {
  name: "pin-tool",
  description: "d",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
} as const;

describe("#1459: the effect option", () => {
  it("is required, one of three classes, and a reason only with at-least-once", () => {
    expectTypeOf<StepEffectOptions["effect"]>().toEqualTypeOf<
      "read-only" | "idempotent" | "at-least-once"
    >();
    expectTypeOf(Tool).toBeFunction();
    // @ts-expect-error — no effect declared
    Tool(base);
    Tool({ ...base, effect: "read-only" });
    Tool({ ...base, effect: "idempotent" });
    Tool({ ...base, effect: "at-least-once", reason: "a duplicate is acceptable" });
    // @ts-expect-error — at-least-once needs a reason
    Tool({ ...base, effect: "at-least-once" });
    // @ts-expect-error — a read-only tool takes no reason
    Tool({ ...base, effect: "read-only", reason: "why" });
    // @ts-expect-error — readOnly (0.1.1) is gone
    Tool({ ...base, effect: "read-only", readOnly: true });
    // @ts-expect-error — not one of the three classes
    Tool({ ...base, effect: "exactly-once" });
  });

  it("is required on an action too", () => {
    // @ts-expect-error — no effect declared
    Action({ name: "x-action", description: "d" });
    Action({ name: "x-action", description: "d", effect: "read-only" });
    Action({ name: "x-action", description: "d", effect: "at-least-once", reason: "r" });
    // @ts-expect-error — at-least-once needs a reason
    Action({ name: "x-action", description: "d", effect: "at-least-once" });
  });
});
