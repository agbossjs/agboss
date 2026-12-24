import { definedOf } from "../../infrastructure/clock.js";
import type {
  PauseScheduleOutcome,
  ScheduleRepository,
} from "../../infrastructure/schedule.repository.js";
import type { CanaryLedger, ErasureStores, Subject } from "./erasure-data.js";
import { APPLICATION, at, claimAt, definitionOf } from "./schedule-data.js";

const applicationOf = ({ tenantId, ownerId }: Subject): string =>
  `${APPLICATION}-${tenantId}-${ownerId}`;

/** Pauses the subject's schedule with an operator's words. */
export const pausedSchedule = (
  schedules: ScheduleRepository,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<PauseScheduleOutcome> =>
  schedules.setPaused(
    { application: applicationOf(subject), schedule: definitionOf().schedule },
    { isPaused: true, reason: ledger.of(subject, "schedules.pauseReason") },
  );

/** A schedule of the tenant that fired the subject's tree and was then paused. */
export async function plantSchedule(
  { schedules }: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  if (schedules === undefined) return;
  const application = applicationOf(subject);
  await schedules.declare(application, [definitionOf({ tenantId: subject.tenantId })]);
  const [claimed] = await schedules.claimDue(application, claimAt(at(0)));
  await schedules.commitEvaluation(definedOf(claimed, "the planted schedule is due").claim, {
    nextFireAt: at(1),
    activeExecutionId: subject.rootExecutionId,
    bufferedSlotAt: undefined,
    fired: { slotAt: at(0), executionId: subject.rootExecutionId, firedAt: at(0) },
  });
  await pausedSchedule(schedules, subject, ledger);
}
