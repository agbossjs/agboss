import type { Page } from "./page.js";
import { ExecutionRecordRepository } from "../infrastructure/execution-record-contract.js";
import type { ExecutionRecordStatusQuery } from "../infrastructure/execution-record-status-page.js";
import type { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { EndedTree } from "../infrastructure/execution-audit-log.repository.js";
import {
  FileRepository,
  type FileKey,
  type FileMetadata,
  type FileOrphanSweep,
  type FileOwner,
  type FileOwnerCompletion,
  type FileSweep,
  type NewFile,
} from "../infrastructure/file.repository.js";
import type { PauseAnswerRecord } from "../flow/runtime/execution-record.js";
import type {
  BuildStore,
  NewSummary,
  NewThread,
  NewTurn,
  StatusContext,
  Summary,
  ThreadStatusTransition,
  Turn,
  TurnOutcome,
} from "../turns/index.js";

/**
 * The stores of a dry run that read through (#1620, ADR-0046): a dry run on an existing thread
 * reads that thread's real turns, summaries and files, and writes only to an in-memory overlay that
 * is dropped with the run. Production never sees a write; the overlay never hides a production row.
 */

/** Far above any thread's length: "all the turns of a thread" for a count. */
const ALL_TURNS = 1_000_000;

const threadKey = (tenantId: string, threadId: string): string => `${tenantId}\u0000${threadId}`;

const byTime = (left: Turn, right: Turn): number => left.createdAt.localeCompare(right.createdAt);

/** Turns of production then of the overlay, oldest first, the last `limit`. */
const lastOf = (production: readonly Turn[], own: readonly Turn[], limit: number): Turn[] =>
  [...production, ...own].sort(byTime).slice(-limit);

/**
 * `ExecutionRecordRepository` for a dry run (#1620): the thread's rows come from production and from
 * the overlay merged, in time order; every write goes to the overlay, which takes the thread over
 * (its owner and workflow) on its first write.
 */
export class ReadThroughRecordRepository extends ExecutionRecordRepository {
  readonly #taken = new Set<string>();

  constructor(
    private readonly production: ExecutionRecordRepository,
    private readonly overlay: ExecutionRecordRepository,
  ) {
    super();
  }

  get builds(): BuildStore {
    return this.overlay.builds;
  }

  ping(): Promise<void> {
    return this.production.ping();
  }

  async createThread(thread: NewThread): Promise<string> {
    const id = await this.overlay.createThread(thread);
    this.#taken.add(threadKey(thread.tenantId, id));
    return id;
  }

  async hasThread(workflow: string, tenantId: string, threadId: string): Promise<boolean> {
    return (
      (await this.overlay.hasThread(workflow, tenantId, threadId)) ||
      (await this.production.hasThread(workflow, tenantId, threadId))
    );
  }

  async threadOwner(
    workflow: string,
    tenantId: string,
    threadId: string,
  ): ReturnType<ExecutionRecordRepository["threadOwner"]> {
    return (
      (await this.overlay.threadOwner(workflow, tenantId, threadId)) ??
      (await this.production.threadOwner(workflow, tenantId, threadId))
    );
  }

  /** The thread exists in the overlay before its first write there: a copy of what production says of it. */
  async #claim(workflow: string, tenantId: string, threadId: string): Promise<void> {
    const key = threadKey(tenantId, threadId);
    if (this.#taken.has(key)) return;
    this.#taken.add(key);
    if (await this.overlay.hasThread(workflow, tenantId, threadId)) return;
    const owner = await this.production.threadOwner(workflow, tenantId, threadId);
    await this.overlay.createThread({ workflow, tenantId, threadId, ownerId: owner?.owner });
  }

  async append(turn: NewTurn, context?: StatusContext): Promise<Turn> {
    await this.#claim(turn.workflow, turn.tenantId, turn.threadId);
    return this.overlay.append(turn, context);
  }

  complete(turnId: string, outcome: TurnOutcome, context?: StatusContext): Promise<void> {
    return this.overlay.complete(turnId, outcome, context);
  }

  completeIfStatus(
    turnId: string,
    expected: ExecutionRecordStatus,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean> {
    return this.overlay.completeIfStatus(turnId, expected, outcome, context);
  }

  completeUnlessInterrupted(
    turnId: string,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean> {
    return this.overlay.completeUnlessInterrupted(turnId, outcome, context);
  }

  async statusHistory(
    tenantId: string,
    threadId: string,
  ): Promise<readonly ThreadStatusTransition[]> {
    return [
      ...(await this.production.statusHistory(tenantId, threadId)),
      ...(await this.overlay.statusHistory(tenantId, threadId)),
    ];
  }

  forgetStatusHistory(tenantId: string, threadId: string): Promise<void> {
    return this.overlay.forgetStatusHistory(tenantId, threadId);
  }

  async lastTurns(tenantId: string, threadId: string, limit: number): Promise<Turn[]> {
    const production = await this.production.lastTurns(tenantId, threadId, limit);
    return lastOf(production, await this.overlay.lastTurns(tenantId, threadId, limit), limit);
  }

  async byIds(ids: readonly string[]): Promise<Turn[]> {
    return [...(await this.production.byIds(ids)), ...(await this.overlay.byIds(ids))];
  }

  findByStatus(query: ExecutionRecordStatusQuery): Promise<Page<Turn>> {
    return this.overlay.findByStatus(query);
  }

  async findByTenantIdAndRunId(tenantId: string, runId: string): Promise<Turn | undefined> {
    return (
      (await this.overlay.findByTenantIdAndRunId(tenantId, runId)) ??
      (await this.production.findByTenantIdAndRunId(tenantId, runId))
    );
  }

  deleteIdleThreads(cutoffs: ReadonlyMap<string, Date>, isEnded: EndedTree): Promise<number> {
    return this.overlay.deleteIdleThreads(cutoffs, isEnded);
  }

  async uncovered(tenantId: string, threadId: string, memory: string): Promise<Turn[]> {
    // a compaction in this run covers what production had: only the overlay's own turns follow it
    const covered = (await this.overlay.summaryCount(tenantId, threadId, memory)) > 0;
    const production = covered ? [] : await this.production.uncovered(tenantId, threadId, memory);
    return [...production, ...(await this.overlay.uncovered(tenantId, threadId, memory))].sort(
      byTime,
    );
  }

  async before(
    tenantId: string,
    threadId: string,
    turnId: string,
    limit: number,
  ): Promise<Turn[]> {
    const own = await this.overlay.byIds([turnId]);
    if (own.length === 0) return this.production.before(tenantId, threadId, turnId, limit);
    const production = await this.production.lastTurns(tenantId, threadId, limit);
    return lastOf(production, await this.overlay.before(tenantId, threadId, turnId, limit), limit);
  }

  async turnNumber(tenantId: string, threadId: string, turnId: string): Promise<number> {
    const own = await this.overlay.byIds([turnId]);
    if (own.length === 0) return this.production.turnNumber(tenantId, threadId, turnId);
    const before = await this.production.lastTurns(tenantId, threadId, ALL_TURNS);
    return before.length + (await this.overlay.turnNumber(tenantId, threadId, turnId));
  }

  addSummary(summary: NewSummary): Promise<Summary> {
    return this.overlay.addSummary(summary);
  }

  async latestSummaries(
    tenantId: string,
    threadId: string,
    memory: string,
    limit: number,
  ): Promise<Summary[]> {
    const production = await this.production.latestSummaries(tenantId, threadId, memory, limit);
    const own = await this.overlay.latestSummaries(tenantId, threadId, memory, limit);
    return [...production, ...own]
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .slice(-limit);
  }

  async summaryCount(tenantId: string, threadId: string, memory: string): Promise<number> {
    return (
      (await this.production.summaryCount(tenantId, threadId, memory)) +
      (await this.overlay.summaryCount(tenantId, threadId, memory))
    );
  }

  savePauseAnswer(tenantId: string, rootExecutionId: string, answer: PauseAnswerRecord): Promise<void> {
    return this.overlay.savePauseAnswer(tenantId, rootExecutionId, answer);
  }

  markPauseAnswerNotTaken(
    tenantId: string,
    rootExecutionId: string,
    answer: PauseAnswerRecord,
  ): Promise<void> {
    return this.overlay.markPauseAnswerNotTaken(tenantId, rootExecutionId, answer);
  }

  async findPauseAnswersByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<PauseAnswerRecord[]> {
    return [
      ...(await this.production.findPauseAnswersByTenantIdAndRootExecutionId(
        tenantId,
        rootExecutionId,
      )),
      ...(await this.overlay.findPauseAnswersByTenantIdAndRootExecutionId(
        tenantId,
        rootExecutionId,
      )),
    ];
  }
}

/** The files a dry run saved, in memory, by key. */
class InMemoryFileRepository extends FileRepository {
  readonly #files = new Map<string, NewFile>();

  ping(): Promise<void> {
    return Promise.resolve();
  }

  save(file: NewFile): Promise<void> {
    this.#files.set(`${file.tenantId}\u0000${file.fileId}`, file);
    return Promise.resolve();
  }

  #at(key: FileKey): NewFile | undefined {
    return this.#files.get(`${key.tenantId}\u0000${key.fileId}`);
  }

  findBytes(key: FileKey): Promise<Uint8Array | undefined> {
    return Promise.resolve(this.#at(key)?.bytes);
  }

  findMetadata(key: FileKey): Promise<FileMetadata | undefined> {
    const file = this.#at(key);
    if (file === undefined) return Promise.resolve(undefined);
    const metadata: Partial<NewFile> = { ...file };
    delete metadata.bytes;
    return Promise.resolve(metadata as FileMetadata);
  }

  markOwnerCompleted(_completion: FileOwnerCompletion): Promise<void> {
    return Promise.resolve();
  }

  deleteExpired(_sweep: FileSweep): Promise<number> {
    return Promise.resolve(0);
  }

  deleteOrphans(_sweep: FileOrphanSweep): Promise<number> {
    return Promise.resolve(0);
  }

  deleteByOwner(owner: FileOwner): Promise<void> {
    for (const [key, file] of this.#files)
      if (file.tenantId === owner.tenantId && file.ownerId === owner.ownerId)
        this.#files.delete(key);
    return Promise.resolve();
  }
}

/**
 * `FileRepository` for a dry run (#1620): a file the run saves stays in memory; one production holds
 * is read as it is. No sweep, no deletion and no completion mark reaches production.
 */
export class ReadThroughFileRepository extends FileRepository {
  readonly #own = new InMemoryFileRepository();

  constructor(private readonly production: FileRepository) {
    super();
  }

  ping(): Promise<void> {
    return this.production.ping();
  }

  save(file: NewFile): Promise<void> {
    return this.#own.save(file);
  }

  async findBytes(key: FileKey): Promise<Uint8Array | undefined> {
    return (await this.#own.findBytes(key)) ?? (await this.production.findBytes(key));
  }

  async findMetadata(key: FileKey): Promise<FileMetadata | undefined> {
    return (await this.#own.findMetadata(key)) ?? (await this.production.findMetadata(key));
  }

  markOwnerCompleted(completion: FileOwnerCompletion): Promise<void> {
    return this.#own.markOwnerCompleted(completion);
  }

  deleteExpired(sweep: FileSweep): Promise<number> {
    return this.#own.deleteExpired(sweep);
  }

  deleteOrphans(sweep: FileOrphanSweep): Promise<number> {
    return this.#own.deleteOrphans(sweep);
  }

  deleteByOwner(owner: FileOwner): Promise<void> {
    return this.#own.deleteByOwner(owner);
  }
}
