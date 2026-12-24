import type { PollPause } from "../application/pause-poll-look.js";
import { answerValidatorOf } from "../channels/decision.js";
import type { ReplacementSends } from "./channel-decision.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { PollParts } from "./pause-poll.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { pollGateOf } from "./poll-gate.js";
import type { ResendReassigned } from "../application/pause-resend-look.js";
import { resendOf } from "./pause-resend.js";
import { reassignForErasureOf } from "./pause-reassign-erasure.js";

/** One workflow's poll of a pause its channel sent, over the parts its replacements' sends are made of and its leases (#1492). */
export const workflowPollOf = (
  sends: ReplacementSends,
  leasing: PollParts["leasing"],
): PollPause => {
  const parts = sends.resumeParts;
  const pollParts: PollParts = {
    pauses: sends.pauses,
    clock: sends.clock,
    deps: sends.deps,
    leasing,
    canContinue: pollGateOf(parts),
    validate: (pause, decision) => {
      answerValidatorOf(pause, parts)(decision);
    },
    decide: sends.decidePoll,
  };
  // the poll's code is loaded with the first poll (#205, #1520: the root import stays lean, like reply reading)
  return async (pause, signal, onClaimed) => {
    const { pollOf } = await lazyLoad(import("./pause-poll.js"));
    return pollOf(pollParts)(pause, signal, onClaimed);
  };
};

/** The looks of the pause timers a workflow's app serves (#946, #1492): the new send of a replacement, the poll of a channel; and an actor erasure's own move of a pause (#1471). */
export interface TimerLooks {
  /** Asks the channel again for a reassigned pause of one of its trees, and marks it sent (the re-send look, #946). */
  readonly resend: ResendReassigned;
  /** Polls the channel of a pending pause of one of its trees (the poll look, #1492). */
  readonly poll: PollPause;
  /** Moves a pause whose one assignee was erased, as the system actor and past `permitReassign` (an actor's erasure, #1471, Decision 136). */
  readonly reassignForErasure: ReturnType<typeof reassignForErasureOf>;
  /** Whether this instance's build may continue the tree of a pause: what the poll and the reminder are guarded by (#1465). */
  readonly canContinue: (pause: PauseRecord) => Promise<boolean>;
}

/** The re-send and the poll of one workflow, over the parts its replacements' sends are made of and its leases. */
export const timerLooksOf = (
  sends: ReplacementSends,
  leasing: PollParts["leasing"],
): TimerLooks => ({
  resend: resendOf(sends),
  poll: workflowPollOf(sends, leasing),
  reassignForErasure: reassignForErasureOf(sends),
  canContinue: pollGateOf(sends.resumeParts),
});
