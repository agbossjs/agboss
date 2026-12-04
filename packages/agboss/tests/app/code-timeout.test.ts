/**
 * #1462 (decision 102): the code of a read-only component runs against the cascade's `defaults.actions.timeout`.
 * A code router whose `route()` never answers fails its step as `StepError.CodeTimeout` — not
 * `ActionOutcomeUnknown`: it changes nothing, so nothing is unknown.
 */
import { describe, expect } from "vitest";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { execute } from "../helpers/flow.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import {
  CodeTimeoutApplication,
  HungRouterStart,
  OwnRouterStart,
} from "./fixtures/code-timeout.application.js";

const test = testWith(CodeTimeoutApplication);

describe("#1462: a code router past the cascade's timeout", () => {
  test("fails the step as StepError.CodeTimeout, naming the router, its kind and the bound", async ({
    app,
    clock,
  }) => {
    const pending = execute(app, HungRouterStart, { text: "go" });
    const failed = expect(pending).rejects.toMatchObject({
      code: "step.code-timeout",
      codeName: "hung-router",
      codeKind: "router",
      timeout: seconds(5),
    });
    await clock.advance(seconds(6));
    await failed;
    await expect(pending).rejects.not.toBeInstanceOf(StepError.ActionOutcomeUnknown);
  });

  test("is still waiting just before the bound", async ({ app, clock }) => {
    const pending = execute(app, HungRouterStart, { text: "go" });
    let settled = false;
    void pending.then(
      () => (settled = true),
      () => (settled = true),
    );
    await clock.advance(seconds(4));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(settled).toBe(false);
    await clock.advance(seconds(2));
    await expect(pending).rejects.toBeInstanceOf(StepError.CodeTimeout);
  });

  test("is cut at the router's own timeout when it declares one, before the cascade's", async ({
    app,
    clock,
  }) => {
    const pending = execute(app, OwnRouterStart, { text: "go" });
    const failed = expect(pending).rejects.toMatchObject({
      code: "step.code-timeout",
      codeName: "own-timeout-router",
      timeout: seconds(2),
    });

    await clock.advance(seconds(3));
    await failed;
  });
});
