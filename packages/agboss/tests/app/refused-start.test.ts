/**
 * #1609: a refusal of an execution's start is known as one, so a deduplicated caller may try again; the same error out of a run
 * whose step met it is not — that run may have had effects.
 */
import { afterEach, describe, expect, vi } from "vitest";
import { Application } from "../../src/application/application.js";
import { ApplicationStoppingError } from "../../src/core/errors.js";
import { refusedStart, startRefused } from "../../src/core/made-change.js";
import { testWith } from "../../src/testing/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import {
  FailedOnceStart,
  FailedOnceWorkflow,
  ReadOnceAction,
} from "./fixtures/failed-once.workflow.js";
import { hours } from "../../src/units/index.js";

@Application({
  name: "refused-start-application",
  version: "1.0.0",
  workflows: [FailedOnceWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
})
class RefusedStartApplication {}

const test = testWith(RefusedStartApplication);
const ITEM = { name: "a", delay: 0, outcome: "ok" };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#1609: an execution refused at its start", () => {
  test("is known as refused: no step ran", async ({ app }) => {
    const step = vi.spyOn(ReadOnceAction.prototype, "execute");

    const error: unknown = await execute(app, FailedOnceStart, { name: 7 }).catch(
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(Error);
    expect(startRefused(error)).toBe(true);
    expect(step).not.toHaveBeenCalled();
  });

  test("a refusal that a step met is the run's failure, no refusal of its start", async ({
    app,
  }) => {
    const nested = refusedStart(new ApplicationStoppingError({ message: "refused" }));
    vi.spyOn(ReadOnceAction.prototype, "execute").mockImplementation(() => {
      throw nested;
    });

    await expect(execute(app, FailedOnceStart, ITEM)).rejects.toBe(nested);

    expect(startRefused(nested)).toBe(false);
  });
});
