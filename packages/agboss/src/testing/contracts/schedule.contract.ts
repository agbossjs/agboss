import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import { pingOf, registerContract } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import { scheduleActiveCases } from "./schedule-active.cases.js";
import { scheduleClaimCases } from "./schedule-claim.cases.js";
import { scheduleDeclareCases } from "./schedule-declare.cases.js";
import { scheduleErasureCases } from "./schedule-erasure.cases.js";
import { scheduleFireCases } from "./schedule-fire.cases.js";
import { scheduleGiveUpCases } from "./schedule-give-up.cases.js";
import { schedulePauseCases } from "./schedule-pause.cases.js";
import { scheduleRaceCases } from "./schedule-race.cases.js";
import { scheduleRetimeCases } from "./schedule-retime.cases.js";
import { scheduleSettleCases } from "./schedule-settle.cases.js";
import { scheduleSinceCases } from "./schedule-since.cases.js";
import { scheduleSkippedCases } from "./schedule-skipped.cases.js";
import { scheduleTakeoverCases } from "./schedule-takeover.cases.js";

/**
 * `ScheduleRepository` (#1615): what a build declares and what a newer one keeps, one claimer per schedule, a slot reserved
 * before it is enqueued and in the ledger after, a rollback, a pause and an erasure that no evaluation under way undoes.
 */
export function scheduleContract(target: ContractTarget<ScheduleRepository>): void {
  registerContract(
    "schedule contract",
    target,
    [
      { title: "declarations", cases: scheduleDeclareCases() },
      { title: "where a schedule goes on after a declaration", cases: scheduleRetimeCases() },
      { title: "claims", cases: scheduleClaimCases() },
      { title: "fires", cases: scheduleFireCases() },
      { title: "reservations of a schedule that changed", cases: scheduleSettleCases() },
      { title: "reservations that are given up", cases: scheduleGiveUpCases() },
      { title: "races with the holder of a claim", cases: scheduleRaceCases() },
      { title: "since when the slots are its own", cases: scheduleSinceCases() },
      { title: "slots skipped before a reservation", cases: scheduleSkippedCases() },
      { title: "takeovers", cases: scheduleTakeoverCases() },
      { title: "pauses", cases: schedulePauseCases() },
      { title: "runs started by hand", cases: scheduleActiveCases() },
      { title: "erasure", cases: scheduleErasureCases() },
    ],
    pingOf,
  );
}
