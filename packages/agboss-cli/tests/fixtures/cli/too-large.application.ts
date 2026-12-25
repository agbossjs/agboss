import { Application } from "../../../../agboss/src/index.js";
import { TestModelProvider } from "../../../../agboss/src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { skippableTrip } from "../../../../agboss/tests/flow/fixtures/skippable-trip.js";

const [TripWorkflow] = skippableTrip({ steps: 17, onError: "undoes-none", hasSharedUndo: true });

/**
 * `agboss check` fixture (#1756): 17 bookings with one undo action, each run or skipped by a router, and a payment
 * whose side path undoes none — more combinations of open actions than the check walks.
 */
@Application({
  modelProvider: TestModelProvider,
  name: "too-large-application",
  version: "1.0.0",
  workflows: [TripWorkflow],
  budgets: TEST_BUDGETS,
})
export class TooLargeApplication {}

// the workflow agboss check types (.agboss/types.d.ts)
export { TripWorkflow };
