import type { PauseActor } from "../../channels/pause-contexts.js";
import { dereferenced } from "./sqlite-pause-notice-actors.js";
import type { PauseRecipients, PauseScanAfter, PauseSeen } from "../pause-notices.js";
import {
  claimPollChange,
  releasePollChange,
  reschedulePollChange,
  resolveOnPollChange,
  type PollSchedule,
} from "../pause-poll-transitions.js";
import type { PauseAnswer, PauseRecord } from "../pause-record.js";
import type { PauseTransition } from "../pause-transitions.js";
import { assertScanLimit } from "../pause-scans.js";
import { oneRowChanged } from "./sqlite-connection.js";
import { SqlitePauseQueryRepository } from "./sqlite-pause-queries.repository.js";

/**
 * The poll of a pause in the SQLite store (#1492): found when due on the pending polls' partial index, then each change one
 * `BEGIN IMMEDIATE` transaction planned by `pause-poll-transitions.ts` — the same conditions every core store reads — so of
 * two connections racing for one poll exactly one claims it and a stalled one's late write finds the claim no longer its own.
 */
export abstract class SqlitePausePollStore extends SqlitePauseQueryRepository {
  async findDuePolls(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertScanLimit(limit);
    return Promise.resolve(this.scans.duePolls(at, limit, after));
  }

  async claimPoll(
    tenantId: string,
    pauseId: string,
    now: Date,
    claimUntil: Date,
    claimToken: string,
  ): Promise<PauseRecord | undefined> {
    return Promise.resolve(
      this.change(tenantId, pauseId, (pause) =>
        claimPollChange(pause, now, { token: claimToken, until: claimUntil }),
      ),
    );
  }

  async reschedulePoll(
    tenantId: string,
    pauseId: string,
    claimToken: string,
    schedule: PollSchedule,
  ): Promise<boolean> {
    const scheduled = this.change(tenantId, pauseId, (pause) =>
      reschedulePollChange(pause, claimToken, schedule),
    );
    return Promise.resolve(scheduled !== undefined);
  }

  async releasePoll(tenantId: string, pauseId: string, claimToken: string): Promise<boolean> {
    const released = this.change(tenantId, pauseId, (pause) =>
      releasePollChange(pause, claimToken),
    );
    return Promise.resolve(released !== undefined);
  }

  async resolveOnPollByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    claimToken: string,
    actor: PauseActor | undefined,
    seen: PauseSeen,
  ): Promise<PauseRecord | undefined> {
    return Promise.resolve(
      this.change(tenantId, pauseId, (pause) =>
        resolveOnPollChange(pause, claimToken, answer, at, recipients, actor, seen),
      ),
    );
  }

  /**
   * One transaction: the pause read, the change planned, written over the status it was read at
   * and its notices appended — all or nothing. The changed record as written (the actor guard applied), or `undefined`.
   */
  protected change(
    tenantId: string,
    pauseId: string,
    plan: (current: PauseRecord) => PauseTransition | undefined,
  ): PauseRecord | undefined {
    return this.connection.transaction(() => {
      const current = this.pauses.findById(tenantId, pauseId);
      if (current === undefined) return undefined;
      const change = plan(current);
      if (change === undefined) return undefined;
      oneRowChanged(this.pauses.write(change.pause, current.status) ? 1 : 0);
      // the row as written: an anonymised actor as its pseudonym (#1471), never the plan's raw id
      const written = this.pauses.guarded(change.pause);
      this.notices.append(change.pause, change.notices);
      dereferenced(this.connection.database, written, change.pause, written);
      return written;
    });
  }
}
