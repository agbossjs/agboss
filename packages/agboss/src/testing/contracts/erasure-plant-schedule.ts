import { definedOf } from "../../infrastructure/clock.js";
import type {
  CommitEvaluationOutcome,
  PauseScheduleOutcome,
  ScheduleRepository,
} from "../../infrastructure/schedule.repository.js";
import type { CanaryLedger, ErasureStores, Subject } from "./erasure-data.js";
import { APPLICATION, at, claimOf, definitionOf, goingOn } from "./schedule-data.js";

const applicationOf = ({ tenantId, ownerId }: Subject): string =>
  `${APPLICATION}-${tenantId}-${ownerId}`;

/** Pauses the subject's schedule with an operator's words. */
export const pausedSchedule = (
  schedules: ScheduleRepository,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<PauseScheduleOutcome> =>
  schedules.pause(
    { application: applicationOf(subject), schedule: definitionOf().schedule },
    ledger.of(subject, "schedules.pauseReason"),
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
  const [claimed] = await schedules.claimDue(application, claimOf());
  await schedules.commitEvaluation(definedOf(claimed, "the planted schedule is due").claim, {
    ...goingOn(1, { activeExecutionId: subject.rootExecutionId }),
    fired: { slotAt: at(0), executionId: subject.rootExecutionId, firedAt: at(0) },
  });
  await pausedSchedule(schedules, subject, ledger);
}

/** A schedule of the tenant whose slot fired the tree of `rootExecutionId`. */
export async function firedFor(
  schedules: ScheduleRepository,
  tenantId: string,
  rootExecutionId: string,
): Promise<void> {
  const commits = await reservedFor(schedules, { tenantId, rootExecutionId });
  const outcome = await commits();
  if (outcome !== "committed") throw new Error(`the planted slot must fire: ${outcome}`);
}

/** A schedule of the tenant whose slot was reserved for the subject's tree; resolves with the commit that is still to come. */
export async function reservedFor(
  schedules: ScheduleRepository,
  { tenantId, rootExecutionId: executionId }: Pick<Subject, "tenantId" | "rootExecutionId">,
): Promise<() => Promise<CommitEvaluationOutcome>> {
  const application = `${APPLICATION}-late`;
  await schedules.declare(application, [definitionOf({ tenantId })]);
  const [claimed] = await schedules.claimDue(application, claimOf());
  const { claim } = definedOf(claimed, "the late schedule is due");
  const fire = { slotAt: at(0), executionId };
  await schedules.reserveFire(claim, fire);
  return () =>
    schedules.commitEvaluation(claim, goingOn(1, { fired: { ...fire, firedAt: at(0) } }));
}
