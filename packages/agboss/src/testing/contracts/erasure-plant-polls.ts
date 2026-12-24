import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import type { PauseRecord } from "../../infrastructure/pause-record.js";
import { seenOf } from "../../infrastructure/pause-seen.js";
import { NINE, pauseOf, RECIPIENTS, TEN } from "./paused-execution-data.js";
import {
  CANARY_MARK,
  type CanaryLedger,
  type ErasureStores,
  type Subject,
} from "./erasure-data.js";

/**
 * What the erasure contract plants through a pause's poll (#1520, #1472's raw-row sweep): a pause its channel's `poll()`
 * answered, `resolveOnPollByTenantIdAndPauseId` given the person the channel verified — an actor of its own, named nowhere
 * else, so a store that drops the argument (or keeps it out of its actor index) fails the sweep by name.
 */

/** The actor a poll found for `tenantId`: one id per tenant, in no other record of the plan. */
export const polledActorOf = (tenantId: string): string =>
  `${CANARY_MARK}actor~${tenantId}~polled~`;

/** The claim token of the plan's polls. */
const TOKEN = "erasure-contract-poll";

/**
 * A sent pause of `subject`, its poll due at nine and claimed then until ten: what `resolveOnPoll` answers under `TOKEN`.
 * `undefined` when the store did not claim it (a broken store: the cases that read the poll's actor then name the gap).
 */
export async function claimedPoll(
  pauses: PausedExecutionRepository,
  subject: Subject,
  pauseId: string,
  input: string,
): Promise<PauseRecord | undefined> {
  const { tenantId, threadId, rootExecutionId } = subject;
  await pauses.findOrCreateByStepKey({
    ...pauseOf(pauseId, `${rootExecutionId}:poll-agent:1:${pauseId}`),
    tenantId,
    threadId,
    rootExecutionId,
    executionId: rootExecutionId,
    input: { text: input },
  });
  await pauses.markSentByTenantIdAndPauseId(tenantId, pauseId, RECIPIENTS, undefined, NINE);
  return pauses.claimPoll(tenantId, pauseId, NINE, TEN, TOKEN);
}

/** Answers the claimed poll of `pauseId` as the store is asked to by the core: with the actor the channel verified. */
export const answeredPoll = async (
  pauses: PausedExecutionRepository,
  subject: Subject,
  pauseId: string,
  actorId: string,
): Promise<PauseRecord | undefined> => {
  const found = await pauses.findByTenantIdAndPauseId(subject.tenantId, pauseId);
  return (
    found &&
    pauses.resolveOnPollByTenantIdAndPauseId(
      subject.tenantId,
      pauseId,
      { decision: { approved: true }, actor: undefined },
      NINE,
      RECIPIENTS,
      TOKEN,
      { id: actorId },
      seenOf(found),
    )
  );
};

/** The pause of `subject` its channel's poll answered, by the tenant's polled actor. */
export async function plantPolledPause(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<void> {
  const pauses = stores.pausedExecutions;
  if (pauses === undefined) return;
  const pauseId = `polled-${subject.tenantId}-${subject.ownerId}`;
  const claimed = await claimedPoll(
    pauses,
    subject,
    pauseId,
    ledger.of(subject, "pausedExecutions.polled"),
  );
  // a store that did not claim it keeps no polled actor: the polled actor's case names the gap
  if (claimed !== undefined)
    await answeredPoll(pauses, subject, pauseId, polledActorOf(subject.tenantId));
}
