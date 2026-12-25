import type { PauseRecipients } from "../../src/infrastructure/pause-notices.js";
import {
  Clock,
  ExecutionRecordStatus,
  IdGenerator,
  Injectable,
  SqliteExecutionRecordRepository,
  SqliteExecutionLeaseRepository,
  SqliteExecutionTreeRepository,
  SqlitePausedExecutionRepository,
  StoreClock,
  ApplicationContext,
  type ExecutionTree,
  type ExecutionTreeValue,
  type Turn,
} from "../../src/index.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/cancel-requests.js";
import type { ExecutionIdentity } from "../../src/infrastructure/execution-lease.repository.js";
import type { TreeMarks } from "../../src/infrastructure/execution-lease-contract.js";
import {
  PauseStatus,
  type PauseAnswer,
  type PauseRecord,
} from "../../src/infrastructure/pause-record.js";

/**
 * #811 AC4 — deliberately broken SQLite stores the A2A fault scenarios must catch:
 *
 * - `KeepingAgainSqliteExecutionLeaseRepository`: `claimExecutionId` says "kept" to an id
 *   kept before — the read repair's fence of the id no longer fences, and the thawed start goes on
 *   under the id of a task already settled start-lost (scenarios 17, 17b), until it reads the cancel
 *   the repair wrote beside its fence (#1609); beside the store below it runs the task;
 * - `CancelBlindSqliteExecutionTreeRepository`: a tree store that never reads a tree's cancel
 *   request back — paired with `CancelBlindSqliteExecutionLeaseRepository` (which hides the lease
 *   row's cancel mark from reads while leaving `requestCancel` and the write fence intact), the
 *   thawed start of 17/17b runs past the cancel, and neither 18's running pass nor 18c's resumed
 *   tree is ever stopped;
 * - `KeepingAgainCancelBlindSqliteExecutionLeaseRepository`: keeps an id twice AND hides the lease
 *   row's cancel mark from reads (both fences gone for 17 and 17b);
 * - `KeptRunSqlitePausedExecutionRepository`: a pause store that never drops a paused run — the run
 *   a cancel ended stays there;
 * - `StalePausesSqlitePausedExecutionRepository`: that store, whose read takes a pause a cancel
 *   withdrew for still waiting and whose resolve says yes to it — every fence of 18b broken (the
 *   resume's re-read before its mark, #850, too), the resume after the cancel runs;
 * - `EndBlindSqliteExecutionRecordRepository` (#901): a record store whose read of a root by its
 *   run id still says `running` once the root failed — a stale read of the end, so a resume's take
 *   no longer sees that its tree is over, and 18d's late resume runs the answer a cancel ended.
 */

@Injectable({ deps: [SqliteConnection, StoreClock, ApplicationContext] })
export class KeepingAgainSqliteExecutionLeaseRepository extends SqliteExecutionLeaseRepository {
  override async claimExecutionId(identity: ExecutionIdentity): Promise<boolean> {
    await super.claimExecutionId(identity);
    return true;
  }
}

@Injectable({ deps: [SqliteConnection, StoreClock, ApplicationContext] })
export class CancelBlindSqliteExecutionLeaseRepository extends SqliteExecutionLeaseRepository {
  override isCancelRequested(): Promise<boolean> {
    return Promise.resolve(false);
  }

  override async markedOf(tree: ExecutionTree): Promise<TreeMarks> {
    return { ...(await super.markedOf(tree)), isCancelRequested: false };
  }
}

@Injectable({ deps: [SqliteConnection, StoreClock, ApplicationContext] })
export class KeepingAgainCancelBlindSqliteExecutionLeaseRepository extends CancelBlindSqliteExecutionLeaseRepository {
  override async claimExecutionId(identity: ExecutionIdentity): Promise<boolean> {
    await super.claimExecutionId(identity);
    return true;
  }
}

@Injectable({ deps: [SqliteConnection] })
export class CancelBlindSqliteExecutionTreeRepository extends SqliteExecutionTreeRepository {
  override findByIdInTree(
    tree: ExecutionTree,
    key: string,
  ): Promise<ExecutionTreeValue | undefined> {
    if (key === CANCEL_REQUEST_KEY) return Promise.resolve(undefined);
    return super.findByIdInTree(tree, key);
  }
}

@Injectable({ deps: [SqliteConnection, Clock] })
export class KeptRunSqlitePausedExecutionRepository extends SqlitePausedExecutionRepository {
  override deleteByTenantIdAndThreadId(): Promise<void> {
    return Promise.resolve();
  }

  override deleteByTenantIdAndThreadIdAndRunId(): Promise<void> {
    return Promise.resolve();
  }
}

@Injectable({ deps: [SqliteConnection, Clock] })
export class StalePausesSqlitePausedExecutionRepository extends KeptRunSqlitePausedExecutionRepository {
  override async findByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
  ): Promise<PauseRecord | undefined> {
    const found = await super.findByTenantIdAndPauseId(tenantId, pauseId);
    // a pause a cancel withdrew read as still waiting: the resume's re-read before its mark passes
    return found?.status === PauseStatus.Cancelled
      ? { ...found, status: PauseStatus.Pending }
      : found;
  }

  override async resolveByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    const resolved = await super.resolveByTenantIdAndPauseId(
      tenantId,
      pauseId,
      answer,
      at,
      recipients,
    );
    if (resolved !== undefined) return resolved;
    // a pause no longer pending answered as if it were: the resume is told it won
    const found = await this.findByTenantIdAndPauseId(tenantId, pauseId);
    return found === undefined ? undefined : { ...found, status: PauseStatus.Resolved };
  }
}

/** The statuses a root ends in without finishing: the blind read says `running` of each. */
const ENDED: readonly ExecutionRecordStatus[] = [
  ExecutionRecordStatus.Failed,
  ExecutionRecordStatus.Guarded,
  ExecutionRecordStatus.Cancelled,
  ExecutionRecordStatus.Stopped,
];

@Injectable({ deps: [SqliteConnection, Clock, ApplicationContext, IdGenerator] })
export class EndBlindSqliteExecutionRecordRepository extends SqliteExecutionRecordRepository {
  override async findByTenantIdAndRunId(
    tenantId: string,
    runId: string,
  ): Promise<Turn | undefined> {
    const record = await super.findByTenantIdAndRunId(tenantId, runId);
    // a cancel ends a root as `cancelled` (#1341), a stop as `stopped`: its late resume is the same one
    const isEnded = ENDED.some((status) => status === record?.status);
    return isEnded && record !== undefined
      ? { ...record, status: ExecutionRecordStatus.Running }
      : record;
  }
}
