import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { Application } from "../../src/application/application.js";
import { describeAssembledApplication } from "../../src/describe/describe-application.js";
import { describeServices } from "../../src/describe/describe-workflow.js";
import { effectLine } from "../../src/describe/effects.js";
import { workflowSnapshotOf } from "../../src/describe/snapshot.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import { Ttl } from "../../src/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import {
  BookTripAction,
  CancelBookingAction,
  ConfirmTripAction,
  TripBookedWorkflowFinish,
  TripNotBookedWorkflowFinish,
  TripWorkflowStart,
} from "../flow/fixtures/compensation-parts.js";
import { onStart, toAction } from "../flow/fixtures/paths.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { days } from "../../src/units/index.js";

/**
 * #1459 AC6 — `agboss describe` prints every tool's and action's effect with its protection, and
 * `describe --json` carries them (`effects`).
 */

@Workflow({
  name: "effects-booking-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(TripWorkflowStart)
      .toAction(BookTripAction)
      .toAction(ConfirmTripAction)
      .onError(StepError, toAction(CancelBookingAction).toFinish(TripNotBookedWorkflowFinish))
      .toFinish(TripBookedWorkflowFinish),
  ],
})
class EffectsBookingWorkflow {}

@Application({
  name: "effects-booking-application",
  version: "1.0.0",
  workflows: [EffectsBookingWorkflow],
  budgets: TEST_BUDGETS,
})
class EffectsBookingApplication {}

const assembled = await applicationOf(EffectsBookingApplication, { withoutIdempotencyKeys: true });
const [booking] = assembled.workflows;
if (booking === undefined) throw new TypeError("the application lists one workflow");

describe("#1459 AC6: describe lists every effect", () => {
  it("the text: an effects section, one line per action", () => {
    const lines = describeAssembledApplication(assembled);

    expect(lines).toContain("effects");
    expect(lines.filter((line) => /^ {2}[a-z-]+-action: /.test(line))).toHaveLength(3);
    expect(lines.some((line) => line.startsWith('  book-trip-action: at least once — "'))).toBe(
      true,
    );
    expect(lines).toContain("  cancel-booking-action: idempotent");
  });

  it("the JSON: effects with their reasons", () => {
    const { effects } = workflowSnapshotOf(booking, describeServices);

    expect(effects.map((one) => one.name)).toEqual([
      "book-trip-action",
      "cancel-booking-action",
      "confirm-trip-action",
    ]);
    expect(effects.every((one) => one.kind === "action")).toBe(true);
  });

  it("an at-least-once line carries its reason, quoted", () => {
    expect(
      effectLine({
        name: "notify-tool",
        kind: "tool",
        effect: "at-least-once",
        reason: "a duplicate notice is acceptable",
      }),
    ).toBe('notify-tool: at least once — "a duplicate notice is acceptable"');
    expect(effectLine({ name: "charge-action", kind: "action", effect: "idempotent" })).toBe(
      "charge-action: idempotent",
    );
  });
});
