import type { DataMap } from "./data-map.js";
import { PAUSED_EXECUTION_DATA_MAP } from "./store-data-maps.js";
import type { PausedExecution } from "../app/paused-runs.js";
import { threadMapKeyOf } from "./in-memory-database.js";
import { assertPausedRunInstants } from "./paused-run-instants.js";
import { PausedExecutionRepository } from "./paused-execution.repository.js";

/**
 * The paused runs of the in-memory store (one per thread of a tenant): its first layer; the pauses
 * and their notices are the layers above.
 */
export abstract class InMemoryPausedRunRepository extends PausedExecutionRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = PAUSED_EXECUTION_DATA_MAP;

  readonly #paused = new Map<string, PausedExecution>();

  ping(): Promise<void> {
    return Promise.resolve();
  }

  findByTenantIdAndThreadId(
    tenantId: string,
    threadId: string,
  ): Promise<PausedExecution | undefined> {
    return Promise.resolve(this.#paused.get(threadMapKeyOf({ tenantId, threadId })));
  }

  save(paused: PausedExecution): Promise<void> {
    try {
      assertPausedRunInstants(paused);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    this.#paused.set(threadMapKeyOf(paused.run), paused);
    return Promise.resolve();
  }

  /** Forgets the paused runs of the tenant's threads `isIn` names (an erasure, #1471); how many. */
  protected erasedRuns(tenantId: string, isIn: (threadId: string) => boolean): number {
    let count = 0;
    for (const [key, paused] of [...this.#paused])
      if (paused.run.tenantId === tenantId && isIn(paused.run.threadId)) {
        this.#paused.delete(key);
        count += 1;
      }
    return count;
  }

  deleteByTenantIdAndThreadId(tenantId: string, threadId: string): Promise<void> {
    this.#paused.delete(threadMapKeyOf({ tenantId, threadId }));
    return Promise.resolve();
  }

  deleteByTenantIdAndThreadIdAndRunId(
    tenantId: string,
    threadId: string,
    runId: string,
  ): Promise<void> {
    const key = threadMapKeyOf({ tenantId, threadId });
    if (this.#paused.get(key)?.run.runId === runId) this.#paused.delete(key);
    return Promise.resolve();
  }
}
