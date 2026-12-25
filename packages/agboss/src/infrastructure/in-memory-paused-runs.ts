import type { ProbedRow } from "./in-memory-tree-probe.js";
import type { DataMap } from "./data-map.js";
import { PAUSED_EXECUTION_DATA_MAP } from "./store-data-maps.js";
import type { PausedExecution } from "../app/paused-runs.js";
import { threadMapKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { refusedIfGoneInMemory } from "./in-memory-erasure-late.js";
import { assertPausedRunInstants } from "./paused-run-instants.js";
import { isLatePausedRun } from "./late-paused-run.js";
import { PausedExecutionRepository } from "./paused-execution.repository.js";
import { InMemoryActors } from "./in-memory-actors.js";
import {
  ActorShape,
  namesActor,
  rewrittenActors,
  type ActorMap,
} from "../core/actors/actor-shapes.js";

/**
 * The paused runs of the in-memory store (one per thread of a tenant): its first layer; the pauses
 * and their notices are the layers above.
 */
export abstract class InMemoryPausedRunRepository extends PausedExecutionRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = PAUSED_EXECUTION_DATA_MAP;

  readonly #paused = new Map<string, PausedExecution>();

  /**
   * `actors` is the instance's rewrite table (the in-memory database's own, so every in-memory store of the instance
   * guards its writes by the same rewrites, #1471); a store built by hand has one of its own.
   */
  protected readonly actors: InMemoryActors;

  constructor(protected readonly database?: InMemoryDatabase) {
    super();
    this.actors = database?.actors ?? new InMemoryActors();
  }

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
    const { tenantId, runId } = paused.run;
    try {
      assertPausedRunInstants(paused);
      // a worker that rests its tree after the tree was erased keeps nothing of it (#1471)
      if (this.database !== undefined)
        refusedIfGoneInMemory(this.database, { tenantId, rootExecutionId: runId }, "savePausedRun");
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    if (this.#isLate(paused)) return Promise.resolve();
    // an anonymised actor never comes back under its id (#1471)
    const run = this.actors.guard.value(paused.run.tenantId, ActorShape.PausedRun, paused.run);
    this.#paused.set(threadMapKeyOf(paused.run), run === paused.run ? paused : { ...paused, run });
    return Promise.resolve();
  }

  /** Whether its tree is over, or a newer run rests on its thread (#1889). */
  #isLate({ run }: PausedExecution): boolean {
    const records = this.database?.demandRecords;
    const recordOf = (runId: string) =>
      records?.recordOf({ tenantId: run.tenantId, rootExecutionId: runId });
    const own = recordOf(run.runId);
    if (own === undefined) return false;
    const kept = this.#paused.get(threadMapKeyOf(run));
    return isLatePausedRun(own, kept === undefined ? undefined : recordOf(kept.run.runId));
  }

  /** The tenant's paused runs with `map` applied to the actors of their pending pauses; how many changed. */
  protected anonymisedRuns(
    at: { readonly tenantId: string; readonly actorId: string },
    map: ActorMap,
  ): number {
    const { tenantId, actorId } = at;
    let count = 0;
    for (const [key, paused] of this.#paused) {
      if (paused.run.tenantId !== tenantId) continue;
      const run = rewrittenActors(ActorShape.PausedRun, paused.run, map) as typeof paused.run;
      if (JSON.stringify(run.pending) === JSON.stringify(paused.run.pending)) continue;
      this.#paused.set(key, { ...paused, run });
      if (namesActor(ActorShape.PausedRun, paused.run, actorId)) count += 1;
    }
    return count;
  }

  /** The paused runs as the probe of a tree reads them (#1689): by their thread and their run (an execution of the tree). */
  protected pausedRunRows(): readonly ProbedRow[] {
    return [...this.#paused.values()].map(({ run }) => ({
      tenantId: run.tenantId,
      threadId: run.threadId,
      executionId: run.runId,
    }));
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
