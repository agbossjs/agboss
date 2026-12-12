import { backoffOf, type Polling } from "../channels/channel-polling.js";
import type { Clock } from "../infrastructure/clock.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { pauseTallyOf } from "../pause/pause-tally.js";
import type { AppDeps } from "./app-deps.js";
import type { PollDecision } from "./channel-decision.js";

/**
 * What one workflow's poll of a pause works with (#1492): its parts, the claim it holds, and the three ways a claimed
 * poll ends without an answer — the claim given back, a failure backed off, the tree found frozen. Split from
 * `pause-poll.ts`, which runs the poll, and `pause-poll-answer.ts`, which writes what it found (#1520).
 */

/** What a workflow's poll reads and writes. */
export interface PollParts {
  readonly pauses: PausedExecutionRepository;
  /** The business clock: when a poll is due, and what it was claimed until. */
  readonly clock: Clock;
  readonly deps: AppDeps;
  /** The tree's marks and the framework's hold. */
  readonly leasing: Pick<ExecutionLeaseRepository, "markedOf" | "raiseFrameworkHold">;
  /** Whether this build may continue the pause's tree (ADR-0043), read-only: it stamps nothing. */
  readonly canContinue: (pause: PauseRecord) => Promise<boolean>;
  /** Checks a polled decision against the pause's answer DTO: throws when it does not fit. */
  readonly validate: (pause: PauseRecord, decision: unknown) => void;
  /** Records the polled answer under the claim's token and moves the tree. */
  readonly decide: PollDecision;
}

/** What one claimed poll works on. */
export interface Claimed {
  readonly pause: PauseRecord;
  readonly token: string;
  readonly polling: Polling;
  readonly signal: AbortSignal;
}

/** The tree a pause belongs to: its tenant and root execution. */
export const treeOf = (pause: PauseRecord): Pick<PauseRecord, "tenantId" | "rootExecutionId"> => ({
  tenantId: pause.tenantId,
  rootExecutionId: pause.rootExecutionId,
});

/** Whether nothing may move the pause's tree now: held, paused from outside, a cancel or a stop asked (its erasure is the pause's removal). */
export async function isFrozen(parts: PollParts, pause: PauseRecord): Promise<boolean> {
  const marks = await parts.leasing.markedOf(treeOf(pause));
  return (
    marks.hold !== undefined ||
    marks.pause !== undefined ||
    marks.isCancelRequested ||
    marks.stop !== undefined
  );
}

/** The poll gave the claim up, schedule untouched: the pause stays due for whoever can poll it. */
export async function released(parts: PollParts, claim: Claimed): Promise<void> {
  const { pause, token } = claim;
  try {
    await parts.pauses.releasePoll(pause.tenantId, pause.pauseId, token);
  } catch {
    // a release that fails leaves the claim to lapse: no other instance polls the pause until then, none is told of it
  }
}

/** Why a poll counts as failed: told in the log, never with a message or a payload. */
export type FailedBecause = "threw" | "invalid-outcome" | "answer-not-recorded";

/** The poll failed: told, counted, and the next one scheduled after a growing pause. */
export async function failed(
  parts: PollParts,
  claim: Claimed,
  because: FailedBecause,
): Promise<void> {
  const { pause, token, polling } = claim;
  const { deps, pauses, clock } = parts;
  const code = because === "invalid-outcome" ? "pause.poll-invalid-outcome" : "pause.poll-failed";
  const text = `the poll of a pause of execution ${pause.rootExecutionId} failed (${because}): it is retried after a growing pause`;
  deps.log.warn(code, text, { tenantId: pause.tenantId, executionId: pause.rootExecutionId });
  pauseTallyOf(deps.pause)?.pollFailed(pause);
  const failures = (pause.pollConsecutiveFailures ?? 0) + 1;
  const at = clock.now();
  const nextPollAt = new Date(at.getTime() + backoffOf(polling, failures));
  await pauses.reschedulePoll(pause.tenantId, pause.pauseId, token, { at, nextPollAt, failures });
}
