import { describe, expectTypeOf, it } from "vitest";
import type {
  ActionDefaults,
  ApplicationDefaults,
  WorkflowDefaults,
} from "../../src/public/flow.js";
import type { Milliseconds } from "../../src/units/index.js";

describe("#1462: defaults.actions", () => {
  it("is a timeout in milliseconds, on the workflow's and the application's defaults", () => {
    expectTypeOf<ActionDefaults>().toEqualTypeOf<{ readonly timeout?: Milliseconds }>();
    expectTypeOf<WorkflowDefaults["actions"]>().toEqualTypeOf<ActionDefaults | undefined>();
    expectTypeOf<ApplicationDefaults["actions"]>().toEqualTypeOf<ActionDefaults | undefined>();
  });

  it("takes no other field", () => {
    // @ts-expect-error a timeout is the one field: there is no built-in value to name
    const bad: ActionDefaults = { timeout: 1000 as Milliseconds, retries: 3 };
    expectTypeOf(bad).toExtend<ActionDefaults>();
  });
});
