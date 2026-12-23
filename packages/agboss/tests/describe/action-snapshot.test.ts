import { StepError } from "../../src/core/error-families/step-errors.js";
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { describeAssembledApplication } from "../../src/describe/describe-application.js";
import { describeServices } from "../../src/describe/describe-workflow.js";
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
import { days } from "../../src/units/index.js";

/**
 * #339 AC4 — `agboss describe` prints each action's `compensateWith` / `committedBy`, and
 * `describe --json` carries them on the action's node (`ActionSnapshot`); an action without them
 * has none, and a workflow without them no `actions` section.
 */

@Workflow({
  name: "booking-workflow",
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
class BookingWorkflow {}

@Application({
  name: "booking-application",
  version: "1.0.0",
  workflows: [BookingWorkflow],
  budgets: TEST_BUDGETS,
})
class BookingApplication {}

const assembled = await applicationOf(BookingApplication, { withoutIdempotencyKeys: true });
const [booking] = assembled.workflows;
if (booking === undefined) throw new TypeError("the application lists one workflow");

describe("#339 AC4: describe shows declared compensation", () => {
  it("the text: one line per action that declares it", () => {
    const lines = describeAssembledApplication(assembled);

    expect(lines).toContain(
      "  book-trip-action  compensateWith cancel-booking-action · committedBy confirm-trip-action",
    );
    expect(lines.filter((line) => line.includes("compensateWith"))).toHaveLength(1);
  });

  it("the JSON: an ActionSnapshot on the action's node, none on the others", () => {
    const { nodes } = workflowSnapshotOf(booking, describeServices);

    expect(nodes.find((node) => node.name === "book-trip-action")?.action).toEqual({
      compensateWith: "cancel-booking-action",
      committedBy: "confirm-trip-action",
    });
    expect(nodes.find((node) => node.name === "confirm-trip-action")).not.toHaveProperty("action");
  });
});

describe("#340: a launched action's undo is automatic on a failed join", () => {
  it("the text says so after its compensateWith", async () => {
    const { UndoApplication } = await import("../flow/runtime/fixtures/undo.workflow.js");
    const lines = describeAssembledApplication(
      await applicationOf(UndoApplication, { withoutIdempotencyKeys: true }),
    );

    expect(lines).toContain(
      "  reserve-room-action  compensateWith release-room-action  (on a failed join: automatic)",
    );
    expect(lines).toContain(
      "  hold-seat-action  compensateWith release-seat-action · committedBy confirm-seat-action",
    );
  });
});
