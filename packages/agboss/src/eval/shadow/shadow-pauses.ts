import { PauseResolution } from "../../infrastructure/pause-record.js";
import type { PauseActor } from "../../channels/pause-contexts.js";
import type { PauseAnswerRecord } from "../../flow/runtime/execution-record.js";
import { PauseRespondent } from "../../pause/respondent.js";

/**
 * The kept answers of a replayed execution's pauses (#1477): every pause of its tree that was answered and whose answer
 * its run took, queued by target in the order asked. A pause the candidate opens takes the next kept answer of its
 * target; one with none left is a pause production never answered there. What is left once the candidate finished is a
 * pause it never opened.
 */

/** The resolutions that carry an answer the run took. */
const ANSWERED = new Set<PauseResolution>([
  PauseResolution.Replied,
  PauseResolution.Decided,
  PauseResolution.DecidedOnPoll,
  PauseResolution.DecidedOnExpiry,
]);

const isAnswered = (pause: PauseAnswerRecord): boolean =>
  ANSWERED.has(pause.resolution) && pause.decision !== undefined && pause.isTaken !== false;

/** A kept answer: the decision, and who answers a delegate's pause (an owner's is answered by the thread's owner). */
export interface KeptAnswer {
  readonly decision: unknown;
  readonly actor?: PauseActor;
}

/** Who answers a delegate's pause in a replay when the record names nobody: a key's text, no person. */
const REPLAY_ACTOR: PauseActor = { id: "shadow-replay" };

const answerOf = (pause: PauseAnswerRecord): KeptAnswer =>
  pause.respondent === PauseRespondent.Delegate
    ? { decision: pause.decision, actor: pause.actor ?? REPLAY_ACTOR }
    : { decision: pause.decision };

export class KeptPauses {
  readonly #queues = new Map<string, KeptAnswer[]>();

  constructor(pauses: readonly PauseAnswerRecord[]) {
    for (const pause of pauses.filter(isAnswered)) {
      const queue = this.#queues.get(pause.target) ?? [];
      queue.push(answerOf(pause));
      this.#queues.set(pause.target, queue);
    }
  }

  /** The next kept answer of `target`; `undefined` when none is left. */
  take(target: string): KeptAnswer | undefined {
    return this.#queues.get(target)?.shift();
  }

  /** The target of the first kept answer no pause took; `undefined` when every one was taken. */
  untaken(): string | undefined {
    for (const [target, queue] of this.#queues) if (queue.length > 0) return target;
    return undefined;
  }
}
