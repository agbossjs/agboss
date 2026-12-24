import { PausedExecutionRepository } from "../paused-execution.repository.js";
import type { PausePollRepository } from "../pause-poll.repository.js";
import type { PauseRecord } from "../pause-record.js";
import type { DemandQuery } from "../wake-demand.js";

/**
 * The poll of a pause as `SqlitePausedExecutionRepository` hands it to the store it holds (#1492, #895): each method is
 * the store's own, the store's layers are no public API.
 */
export abstract class SqlitePollDelegates extends PausedExecutionRepository {
  /** The store the poll is delegated to. */
  protected abstract get polls(): PausePollRepository &
    Required<Pick<PausedExecutionRepository, "countDueActions">>;

  /** The due actions of the wake demand (#786). */
  override countDueActions(now: Date, query?: DemandQuery): Promise<number> {
    return this.polls.countDueActions(now, query);
  }

  findDuePolls(
    ...args: Parameters<PausePollRepository["findDuePolls"]>
  ): Promise<readonly PauseRecord[]> {
    return this.polls.findDuePolls(...args);
  }

  claimPoll(
    ...args: Parameters<PausePollRepository["claimPoll"]>
  ): Promise<PauseRecord | undefined> {
    return this.polls.claimPoll(...args);
  }

  reschedulePoll(...args: Parameters<PausePollRepository["reschedulePoll"]>): Promise<boolean> {
    return this.polls.reschedulePoll(...args);
  }

  releasePoll(...args: Parameters<PausePollRepository["releasePoll"]>): Promise<boolean> {
    return this.polls.releasePoll(...args);
  }

  resolveOnPollByTenantIdAndPauseId(
    ...args: Parameters<PausePollRepository["resolveOnPollByTenantIdAndPauseId"]>
  ): Promise<PauseRecord | undefined> {
    return this.polls.resolveOnPollByTenantIdAndPauseId(...args);
  }
}
