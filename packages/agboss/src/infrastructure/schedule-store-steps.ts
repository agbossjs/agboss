/**
 * The rules of the schedules' store (#1615), for whoever writes a `ScheduleRepository`: the in-memory store, the SQLite store
 * and a store of another database run the same functions, so that one text decides whether a slot fires. They are part of the
 * store contract, as `ScheduleRepository` itself is.
 *
 * Every step is pure but for the `ScheduleTables` it is given: it reads the rows through them, writes through them, and
 * answers what the method answers. It asks no clock and draws nothing at random: `now` is an argument, the store's own time,
 * read after the locks. A step is one atomic step only when its caller makes it one:
 *
 * 1. begin the transaction and lock what the step reads — the rows, a tenant's mark, the fence of a fire's tree;
 * 2. read them and give the step a `ScheduleTables` over what was read, whose `save` and `saveFire` take note;
 * 3. write what they noted, in the same transaction, and commit.
 *
 * A database without row locks writes a row only where its token is still the one it read (`claim_token`), and runs the whole
 * step again when it is not. A step that throws (an invalid `Date`) has written nothing yet.
 */
export {
  claimStep as claimSchedulesStep,
  commitStep as commitScheduleStep,
  declareStep as declareSchedulesStep,
  pauseStep as pauseScheduleStep,
  reserveStep as reserveScheduleStep,
  resumeStep as resumeScheduleStep,
  type FiredSlot,
  type ScheduleTables,
} from "./schedule-steps.js";
export {
  giveUpStep as giveUpScheduleStep,
  holdStep as holdScheduleStep,
} from "./schedule-reservation-steps.js";
export {
  erasedRow as erasedScheduleRow,
  isClaimable as isScheduleClaimable,
  isWaiting as isScheduleWaiting,
  type ScheduleRow,
} from "./schedule-row.js";
export type { Declarer as ScheduleDeclarer } from "./schedule-ownership.js";
