import { randomBytes } from "node:crypto";
import type { Milliseconds } from "../../units/index.js";
import type {
  PauseFilter,
  PauseNoticeClaim,
  PauseNoticeCounts,
  PausePage,
  PauseScanAfter,
  SetAsideMailbox,
} from "../pause-notices.js";
import type { PauseRecord } from "../pause-record.js";
import { assertListing, assertScanLimit, seqOfCursor } from "../pause-scans.js";
import { SqlitePausedRunRepository } from "./sqlite-paused-runs.repository.js";
import { dueActionsOf } from "./sqlite-wake-demand.js";
import { stepOf } from "../in-memory-step.js";
import type { DemandQuery } from "../wake-demand.js";

/**
 * The second layer of `SqlitePausedExecutionRepository`: the scans, the retention's look and
 * delete, and the delivery of notices — each one step of its own transaction.
 */
export abstract class SqlitePauseQueryRepository extends SqlitePausedRunRepository {
  async findPendingByExpiresAtBefore(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertScanLimit(limit);
    return Promise.resolve(this.scans.pendingDue("expires_at", at, limit, after));
  }

  async findPendingByRemindAtBefore(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertScanLimit(limit);
    return Promise.resolve(this.scans.pendingDue("remind_at", at, limit, after));
  }

  async findPendingUnsentReassignedBefore(
    cutoff: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertScanLimit(limit);
    return Promise.resolve(this.scans.reassignedUnsent(cutoff, limit, after));
  }

  async findOpenAfter(after: string | undefined, limit: number): Promise<PausePage> {
    assertScanLimit(limit);
    return Promise.resolve(this.scans.open(seqOfCursor(after), limit));
  }

  async findPageByTenantId(
    tenantId: string,
    filter: PauseFilter,
    limit: number,
    after?: string,
  ): Promise<PausePage> {
    assertListing(filter, limit);
    return Promise.resolve(this.scans.ofTenant(tenantId, filter, seqOfCursor(after), limit));
  }

  async findPageOfAllTenants(
    filter: PauseFilter,
    limit: number,
    after?: string,
  ): Promise<PausePage> {
    assertListing(filter, limit);
    return Promise.resolve(this.scans.ofAllTenants(filter, seqOfCursor(after), limit));
  }

  async findClosedByResolvedAtBefore(
    cutoff: Date,
    limit: number,
    after?: string,
  ): Promise<PausePage> {
    assertScanLimit(limit);
    return Promise.resolve(this.scans.closedBefore(cutoff, seqOfCursor(after), limit));
  }

  async deleteByResolvedAtBefore(cutoff: Date): Promise<void> {
    this.connection.transaction(() => {
      this.scans.removeClosedBefore(cutoff);
    });
    return Promise.resolve();
  }

  async claimNoticesDue(
    at: Date,
    limit: number,
    claimFor: Milliseconds,
    recipients: readonly string[],
  ): Promise<readonly PauseNoticeClaim[]> {
    assertScanLimit(limit);
    const claims = this.connection.transaction(() =>
      this.notices.claimDue(at, limit, claimFor, recipients, () => randomBytes(16).toString("hex")),
    );
    return Promise.resolve(claims);
  }

  async ackNotice(claim: PauseNoticeClaim, at: Date): Promise<PauseNoticeClaim | undefined> {
    return Promise.resolve(this.connection.transaction(() => this.notices.ack(claim, at)));
  }

  async renewNotice(
    claim: PauseNoticeClaim,
    at: Date,
    claimFor: Milliseconds,
  ): Promise<PauseNoticeClaim | undefined> {
    return Promise.resolve(
      this.connection.transaction(() => this.notices.renew(claim, at, claimFor)),
    );
  }

  async retryNotice(
    claim: PauseNoticeClaim,
    nextAttemptAt: Date,
    problem: string,
  ): Promise<boolean> {
    return Promise.resolve(
      this.connection.transaction(() => this.notices.retry(claim, nextAttemptAt, problem)),
    );
  }

  async setAsideNotices(claim: PauseNoticeClaim, _at: Date, problem: string): Promise<boolean> {
    return Promise.resolve(
      this.connection.transaction(() => this.notices.setAside(claim, problem)),
    );
  }

  async setAsideStaleNoticesBefore(
    writtenBefore: Date,
    at: Date,
    problem: string,
    limit: number,
  ): Promise<readonly SetAsideMailbox[]> {
    assertScanLimit(limit);
    return Promise.resolve(
      this.connection.transaction(() =>
        this.notices.setAsideStale(writtenBefore, at, problem, limit),
      ),
    );
  }

  override countDueActions(now: Date, query?: DemandQuery): Promise<number> {
    return stepOf(() => dueActionsOf(this.connection.database, now, query));
  }

  async countNotices(): Promise<PauseNoticeCounts> {
    return Promise.resolve(this.notices.count());
  }
}
