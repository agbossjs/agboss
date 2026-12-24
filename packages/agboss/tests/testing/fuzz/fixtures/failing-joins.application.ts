import {
  Action,
  LimitError,
  StepError,
  listOf,
  optional,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import type { Class } from "../../../../src/components/injection.js";
import { KeyText } from "../../../../src/dto/index.js";
import type { DtoClass } from "../../../../src/dto/types.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days, seconds } from "../../../../src/units/index.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onAction, onStart, skip, toAction, toFinish, toWorkflow } from "../../../helpers/flow.js";

/** #1873: joins whose `.onError` is reached only when a branch fails, launched by a start or by an action. */

class TripDto {
  @KeyText({ maxLength: 9 }) tripId!: string;
}
class FlightDto {
  @KeyText({ maxLength: 9 }) flightId!: string;
}
class HotelDto {
  @KeyText({ maxLength: 9 }) hotelId!: string;
}
class CarDto {
  @KeyText({ maxLength: 9 }) carId!: string;
}

export class BookingError extends Error {
  override name = "BookingError";
}
export class SoldOutError extends Error {
  override name = "SoldOutError";
}

type Shape = Parameters<typeof Action>[0]["input"];

const action = (name: string, input: Shape, output: DtoClass): Class => {
  @Action({ name, description: name, effect: "read-only", timeout: seconds(5), input, output })
  class StepAction {
    execute(): unknown {
      throw new Error("the fuzzer answers for it");
    }
  }
  return StepAction;
};

const AcceptAction = action("accept-action", { trip: TripDto }, TripDto);
const FlightAction = action("flight-action", { trip: TripDto }, FlightDto);
const HotelAction = action("hotel-action", { trip: TripDto }, HotelDto);
const CarAction = action("car-action", { trip: TripDto }, CarDto);
const PairAction = action("pair-action", { flight: FlightDto, hotel: HotelDto }, FlightDto);
const TripleAction = action(
  "triple-action",
  { flight: FlightDto, hotel: HotelDto, car: CarDto },
  FlightDto,
);
/** Its trip replaces the start's, so the way through and the error path can meet at one step. */
const RebookAction = action("rebook-action", { flight: FlightDto, hotel: HotelDto }, TripDto);
const NotifyAction = action("notify-action", { trip: TripDto }, CarDto);
/** A list may not be one of several outputs: the ways out of a list of trips end with one. */
const FirstTripAction = action("first-trip-action", { trips: listOf(TripDto) }, TripDto);
const TripsCutAction = action("trips-cut-action", { trips: listOf(TripDto) }, TripDto);
const CountAction = action("count-action", { flights: listOf(FlightDto) }, FlightDto);

@WorkflowStart({ name: "joins-workflow-start", description: "A trip", input: TripDto })
class TripStart {}

@WorkflowStart({ name: "joins-list-workflow-start", description: "Trips", input: listOf(TripDto) })
class TripsStart {}

@WorkflowFinish({ name: "joins-booked-workflow-finish", description: "Ok", output: FlightDto })
class BookedFinish {}

@WorkflowFinish({ name: "joins-failed-workflow-finish", description: "No", output: TripDto })
class FailedFinish {}

type Flow = Parameters<typeof Workflow>[0]["flow"];

const joinsApplication = (name: string, flow: Flow): Class => {
  @Workflow({
    name: `${name}-workflow`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow,
  })
  class JoinsWorkflow {}

  @Application({
    name: `${name}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [JoinsWorkflow],
    budgets: TEST_BUDGETS,
  })
  class JoinsApplication {}
  return JoinsApplication;
};

export const pairByStart = joinsApplication("pair-by-start", [
  onStart(TripStart)
    .inParallel([toAction(FlightAction), toAction(HotelAction)])
    .join()
    .onError(BookingError, toFinish(FailedFinish))
    .toAction(PairAction)
    .toFinish(BookedFinish),
]);

export const pairByAction = joinsApplication("pair-by-action", [
  onStart(TripStart)
    .toAction(AcceptAction)
    .inParallel([toAction(FlightAction), toAction(HotelAction)])
    .join()
    .onError(BookingError, toFinish(FailedFinish))
    .toAction(PairAction)
    .toFinish(BookedFinish),
]);

export const tripleByStart = joinsApplication("triple-by-start", [
  onStart(TripStart)
    .inParallel([toAction(FlightAction), toAction(HotelAction), toAction(CarAction)])
    .join()
    .onError(BookingError, toFinish(FailedFinish))
    .toAction(TripleAction)
    .toFinish(BookedFinish),
]);

@WorkflowFinish({
  name: "joins-too-many-workflow-finish",
  description: "Too many",
  output: TripDto,
})
class TooManyFinish {}

/** One branch for each item of the start's own list, no more than four. */
export const itemsByStart = joinsApplication("items-by-start", [
  onStart(TripsStart)
    .forEachItem(toAction(FlightAction), { maxItems: 4 })
    .join()
    .onError(BookingError, toAction(FirstTripAction).toFinish(FailedFinish))
    .onError(LimitError.Items, toAction(TripsCutAction).toFinish(TooManyFinish))
    .toAction(CountAction)
    .toFinish(BookedFinish),
]);

@WorkflowFinish({ name: "joins-notified-workflow-finish", description: "Told", output: CarDto })
class NotifiedFinish {}

/** The step both ways end at goes on from here: a step reached from several places has a path of its own. */
const notified = onAction(NotifyAction).toFinish(NotifiedFinish);

/** The way through ends at the step the error path starts with. */
export const meetingByStart = joinsApplication("meeting-by-start", [
  onStart(TripStart)
    .inParallel([toAction(FlightAction), toAction(HotelAction)])
    .join()
    .onError(BookingError, toAction(NotifyAction))
    .toAction(RebookAction)
    .toAction(NotifyAction),
  notified,
]);

export const meetingByAction = joinsApplication("meeting-by-action", [
  onStart(TripStart)
    .toAction(AcceptAction)
    .inParallel([toAction(FlightAction), toAction(HotelAction)])
    .join()
    .onError(BookingError, toAction(NotifyAction))
    .toAction(RebookAction)
    .toAction(NotifyAction),
  notified,
]);

/** Two errors that lead to one step. */
export const twoErrorsByStart = joinsApplication("two-errors-by-start", [
  onStart(TripStart)
    .inParallel([toAction(FlightAction), toAction(HotelAction)])
    .join()
    .onError(BookingError, toAction(NotifyAction))
    .onError(SoldOutError, toAction(NotifyAction))
    .toAction(RebookAction)
    .toAction(NotifyAction),
  notified,
]);

@WorkflowStart({ name: "joins-hotel-workflow-start", description: "A trip", input: TripDto })
class HotelStart {}

@WorkflowFinish({ name: "joins-hotel-workflow-finish", description: "Ok", output: HotelDto })
class HotelFinish {}

@Workflow({
  name: "joins-hotel-workflow",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(HotelStart).toAction(HotelAction).toFinish(HotelFinish)],
})
class HotelWorkflow {}

/** One branch is a child workflow, which the fuzzer gives no order: the other one has to fail. */
export const childBesideAction = joinsApplication("child-beside-action", [
  onStart(TripStart)
    .inParallel([toAction(FlightAction), toWorkflow(HotelWorkflow)])
    .join()
    .onError(BookingError, toFinish(FailedFinish))
    .toAction(PairAction)
    .toFinish(BookedFinish),
]);

/** The car may be missing. */
const CheckOutAction = action(
  "check-out-action",
  { flight: FlightDto, car: optional(CarDto) },
  FlightDto,
);
const CarTripAction = action(
  "car-trip-action",
  { flight: FlightDto, car: optional(CarDto) },
  TripDto,
);
const ChooseAction = action("choose-action", { flights: listOf(FlightDto) }, TripDto);
const HotelsAction = action("hotels-action", { hotels: listOf(HotelDto) }, FlightDto);

/** Every branch is a child workflow: none can be made to fail. */
export const childrenOnly = joinsApplication("children-only", [
  onStart(TripsStart)
    .forEachItem(toWorkflow(HotelWorkflow), { takeFirst: 4 })
    .join()
    .onError(BookingError, toAction(FirstTripAction).toFinish(FailedFinish))
    .toAction(HotelsAction)
    .toFinish(BookedFinish),
]);

/** The last branch drops out of the join when it fails: only the first one fails it. */
export const skippedBranch = joinsApplication("skipped-branch", [
  onStart(TripStart)
    .inParallel([toAction(FlightAction), toAction(CarAction).onError(BookingError, skip())])
    .join()
    .onError(BookingError, toFinish(FailedFinish))
    .toAction(CheckOutAction)
    .toFinish(BookedFinish),
]);

/** The runtime wraps what an action throws: the skip of the wrapper drops it too. The two ways meet at one step. */
export const skippedStepError = joinsApplication("skipped-step-error", [
  onStart(TripStart)
    .inParallel([toAction(FlightAction), toAction(CarAction).onError(StepError.Action, skip())])
    .join()
    .onError(BookingError, toAction(NotifyAction))
    .toAction(CarTripAction)
    .toAction(NotifyAction),
  notified,
]);

/** A quorum of `min` of three, whose error path starts at the step the way through ends at. */
const quorumOf = (name: string, min: number): Class =>
  joinsApplication(name, [
    onStart(TripStart)
      .inParallel([toAction(FlightAction), toAction(FlightAction), toAction(FlightAction)])
      .joinQuorum({ min })
      .onError(StepError.QuorumNotReached, toAction(NotifyAction))
      .toAction(ChooseAction)
      .toAction(NotifyAction),
    notified,
  ]);

/** It goes on without one of the three: one failure proves nothing. */
export const sparingQuorum = quorumOf("sparing-quorum", 2);

/** It needs each of them. */
export const wholeQuorum = quorumOf("whole-quorum", 3);
