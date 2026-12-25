/**
 * The rules of the schedules' store (#1615), for whoever writes a `ScheduleRepository`: the in-memory store, the SQLite store
 * and a store of another database run the same functions, so that one text decides whether a slot fires. They are part of the
 * store contract, as `ScheduleRepository` itself is.
 *
 * Every step is pure but for the `ScheduleTables` it is given: it reads the rows through them, writes through them, and
 * answers what the method answers. It asks no clock and draws nothing at random: `now` is an argument, the store's own time,
 * read after the locks. A step is one atomic step only when its caller makes it one:
 *
 * 1. begin the transaction and lock what the step reads (the list below);
 * 2. read it and give the step a `ScheduleTables` over what was read, whose `save` and `saveFire` take note;
 * 3. write all that they noted — every row, and the ledger's — in the same transaction, and commit.
 *
 * What each step asks for:
 *
 * - declare: ALL rows of the application and the mark of every definition's tenant. A row left out is taken for a new one;
 * - claim: the application's rows; one that another transaction has locked may be left out;
 * - reserve: the row, and what the ledger says of `fire.slotAt`;
 * - commit: the row and, with `fired`, the fence of the tree `fired.executionId`, for the reservation's tenant and for the
 *   schedule's: which of them it is of, the row says;
 * - give up, hold, pause, resume, name the active run: the row.
 *
 * What is not there cannot be locked: a schedule declared for the first time, the mark of a tenant, the fence of a tree. Take a
 * lock that needs no row, in the erasure too: an advisory lock of the transaction (PostgreSQL), a lock row made first (MySQL),
 * a document that both sides write (MongoDB). When another one made the new schedule first, run the step again.
 *
 * Without row locks, compare a revision of your own that EVERY save moves, and run the whole step again when it is not the one
 * you read. The token does not do: a reservation and its giving up leave it as it is, for the claim goes on, so a write that
 * compares the token alone takes a reservation away. A step that throws (an invalid `Date`) has written nothing yet.
 */
export {
  claimStep as claimSchedulesStep,
  commitStep as commitScheduleStep,
  declareStep as declareSchedulesStep,
  nameActiveStep as nameActiveScheduleStep,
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
