import type { PauseActor } from "../channels/pause-contexts.js";
import { stepOf } from "./in-memory-step.js";
import { copiedPause } from "./pause-copies.js";
import { InMemoryPauseQueryRepository } from "./in-memory-pause-queries.js";
import type { PauseRecipients, PauseScanAfter, PauseSeen } from "./pause-notices.js";
import {
  claimPollChange,
  isPollDueAt,
  releasePollChange,
  reschedulePollChange,
  resolveOnPollChange,
  type PollSchedule,
} from "./pause-poll-transitions.js";
import type { PauseAnswer, PauseRecord } from "./pause-record.js";
import { assertScanLimit, firstByTime, isPast, type Timed } from "./pause-scans.js";

/**
 * The poll of a pause in the in-memory store (#1492): found when due, then each change one synchronous step planned by
 * `pause-poll-transitions.ts` — the same conditions every core store reads.
 */
export abstract class InMemoryPausePollStore extends InMemoryPauseQueryRepository {
  async findDuePolls(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertScanLimit(limit);
    const due = this.pauses().flatMap((pause): Timed[] =>
      isPollDueAt(pause, at) && (after === undefined || isPast(after, pause.nextPollAt, pause))
        ? [{ time: pause.nextPollAt, pause }]
        : [],
    );
    return Promise.resolve(firstByTime(due, limit).map(copiedPause));
  }

  claimPoll(
    tenantId: string,
    pauseId: string,
    now: Date,
    claimUntil: Date,
    claimToken: string,
  ): Promise<PauseRecord | undefined> {
    return stepOf(() =>
      this.book.change(tenantId, pauseId, (pause) =>
        claimPollChange(pause, now, { token: claimToken, until: claimUntil }),
      ),
    );
  }

  reschedulePoll(
    tenantId: string,
    pauseId: string,
    claimToken: string,
    schedule: PollSchedule,
  ): Promise<boolean> {
    return stepOf(
      () =>
        this.book.change(tenantId, pauseId, (pause) =>
          reschedulePollChange(pause, claimToken, schedule),
        ) !== undefined,
    );
  }

  releasePoll(tenantId: string, pauseId: string, claimToken: string): Promise<boolean> {
    return stepOf(
      () =>
        this.book.change(tenantId, pauseId, (pause) => releasePollChange(pause, claimToken)) !==
        undefined,
    );
  }

  resolveOnPollByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    claimToken: string,
    actor: PauseActor | undefined,
    seen: PauseSeen,
  ): Promise<PauseRecord | undefined> {
    return stepOf(() =>
      this.book.change(tenantId, pauseId, (pause) =>
        resolveOnPollChange(pause, claimToken, answer, at, recipients, actor, seen),
      ),
    );
  }
}
