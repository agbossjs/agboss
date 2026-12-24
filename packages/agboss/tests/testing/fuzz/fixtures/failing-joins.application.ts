import {
  Action,
  LimitError,
  listOf,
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
import { onStart, toAction, toFinish } from "../../../helpers/flow.js";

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
const CountAction = action("count-action", { flights: listOf(FlightDto) }, FlightDto);

@WorkflowStart({ name: "joins-workflow-start", description: "A trip", input: TripDto })
class TripStart {}

@WorkflowStart({ name: "joins-list-workflow-start", description: "Trips", input: listOf(TripDto) })
class TripsStart {}

@WorkflowFinish({ name: "joins-booked-workflow-finish", description: "Ok", output: FlightDto })
class BookedFinish {}

@WorkflowFinish({ name: "joins-failed-workflow-finish", description: "No", output: TripDto })
class FailedFinish {}

@WorkflowFinish({
  name: "joins-trips-failed-workflow-finish",
  description: "None",
  output: listOf(TripDto),
})
class TripsFailedFinish {}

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
  output: listOf(TripDto),
})
class TooManyFinish {}

/** One branch for each item of the start's own list, no more than four. */
export const itemsByStart = joinsApplication("items-by-start", [
  onStart(TripsStart)
    .forEachItem(toAction(FlightAction), { maxItems: 4 })
    .join()
    .onError(BookingError, toFinish(TripsFailedFinish))
    .onError(LimitError.Items, toFinish(TooManyFinish))
    .toAction(CountAction)
    .toFinish(BookedFinish),
]);
