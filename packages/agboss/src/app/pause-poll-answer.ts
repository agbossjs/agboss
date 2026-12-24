import { isPollDelay, pollDelayOf } from "../channels/channel-polling.js";
import { checkedExternalRef } from "../flow/runtime/pause.js";
import { PauseStatus } from "../infrastructure/pause-record.js";
import type { PolledAnswer } from "./channel-decision.js";
import { errorNamesOf } from "./error-names.js";
import { failed, isFrozen, released, type Claimed, type PollParts } from "./pause-poll-parts.js";
import { isPollRejection } from "./poll-actor.js";

/**
 * What a claimed poll writes once its channel answered (#1492, #1520): the next poll scheduled where the channel said
 * (`awaitReply`), or the answer it found — a decision checked against the answer DTO, or a person's reply read by the
 * pause's `@ChannelInterpreter` — recorded under the claim and the tree moved. An answer refused for who gave it
 * (`permitAnswer`, the respondent, the actor's text) or for what it said (a reply no interpreter could read) is told as
 * `pause.poll-rejected` with no payload, and the pause waits on: nothing is marked or recorded, and the next poll is due
 * at the channel's usual pace.
 */

/** The poll found no answer: the next one is scheduled where the channel said, and the reference it gave is kept. */
export async function waitingOn(
  parts: PollParts,
  claim: Claimed,
  outcome: { readonly externalRef?: string | undefined; readonly nextPollIn?: unknown },
): Promise<void> {
  const { pause, token, polling } = claim;
  const { nextPollIn } = outcome;
  if (nextPollIn !== undefined && !isPollDelay(nextPollIn))
    return failed(parts, claim, "invalid-outcome");
  let externalRef: string | undefined;
  try {
    externalRef = checkedExternalRef(polling.channel.name, outcome.externalRef);
  } catch {
    return failed(parts, claim, "invalid-outcome");
  }
  const at = parts.clock.now();
  const nextPollAt = new Date(at.getTime() + pollDelayOf(polling, nextPollIn));
  await parts.pauses.reschedulePoll(pause.tenantId, pause.pauseId, token, {
    at,
    nextPollAt,
    failures: 0,
    externalRef,
  });
}

/**
 * The answer the poll found was refused (#1520): told — the error's names, never its message, the actor or the reply —
 * and the pause, still pending under this claim, is polled again at the channel's usual pace (the poll itself worked).
 */
export async function rejected(
  parts: PollParts,
  claim: Claimed,
  error: unknown,
  refusedCandidateId?: string,
): Promise<void> {
  const { pause, token, polling } = claim;
  const text = `the answer a poll found for execution ${pause.rootExecutionId} was refused (${errorNamesOf(error)}): the pause waits on`;
  parts.deps.log.warn("pause.poll-rejected", text, {
    tenantId: pause.tenantId,
    executionId: pause.rootExecutionId,
  });
  const at = parts.clock.now();
  const nextPollAt = new Date(at.getTime() + pollDelayOf(polling, undefined));
  await parts.pauses.reschedulePoll(pause.tenantId, pause.pauseId, token, {
    at,
    nextPollAt,
    failures: 0,
    refusedCandidateId,
  });
}

/**
 * Records the answer and moves the tree. Not recorded: the pause closed meanwhile, or was changed in place since the claim
 * (assigned to someone else, another deadline) — a claim that is still this poll's is given back, so the pause is asked about
 * again as it is now.
 */
async function decidedOrReleased(
  parts: PollParts,
  claim: Claimed,
  answer: PolledAnswer,
): Promise<void> {
  if (!(await parts.decide(claim.pause, answer, claim.token))) await released(parts, claim);
}

/** The poll found the answer: a decision checked against the answer DTO, recorded under the claim, the tree moved. */
export async function answeredOn(
  parts: PollParts,
  claim: Claimed,
  answer: PolledAnswer,
  candidateId?: string,
): Promise<void> {
  const { pause, token } = claim;
  if (answer.kind === "decision") {
    try {
      parts.validate(pause, answer.decision);
    } catch (error) {
      // a candidate that names itself and fails the DTO is a refused one; an unnamed one is a bad outcome
      if (candidateId !== undefined) return rejected(parts, claim, error, candidateId);
      return failed(parts, claim, "invalid-outcome");
    }
  }
  // frozen since the call began: the claim is given back, and the poll runs again once the tree moves
  if (await isFrozen(parts, pause)) return released(parts, claim);
  try {
    await decidedOrReleased(parts, claim, answer);
  } catch (error) {
    // refused before anything was marked or recorded: the pause waits on
    if (isPollRejection(error)) return rejected(parts, claim, error, candidateId);
    // recorded or not, never a failure of the workflow: told; a pause still waiting under this claim is backed off
    const text = `the answer a poll found for execution ${pause.rootExecutionId} could not be applied (${errorNamesOf(error)})`;
    parts.deps.log.warn("pause.poll-failed", text, {
      tenantId: pause.tenantId,
      executionId: pause.rootExecutionId,
    });
    const now = await parts.pauses.findByTenantIdAndPauseId(pause.tenantId, pause.pauseId);
    if (now?.status === PauseStatus.Pending && now.pollClaimToken === token)
      await failed(parts, { ...claim, pause: now }, "answer-not-recorded");
  }
}
