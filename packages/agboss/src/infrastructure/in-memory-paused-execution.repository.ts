import type { ErasableStore } from "./execution-erasure.js";
import { erasedPauses } from "./in-memory-pause-erase.js";
import { Injectable } from "../components/decorators.js";
import { InMemoryPauseStore } from "./in-memory-pause-store.js";

/**
 * The built-in default: paused executions in memory — another application instance cannot resume
 * them, and they are lost on restart. Every operation is one synchronous step of the store behind
 * it (`in-memory-pause-store.ts`), so it is atomic.
 */
@Injectable()
export class InMemoryPausedExecutionRepository extends InMemoryPauseStore {
  /** Executes the data map's erasure for the scope (#1471, ADR-0037): the pauses, their notices and the paused runs. */
  readonly eraseData: ErasableStore["eraseData"] = (target) =>
    erasedPauses(target, {
      pauses: () => this.pauses(),
      book: this.book,
      runs: (tenantId, isIn) => this.erasedRuns(tenantId, isIn),
    });

  override ping(): Promise<void> {
    return Promise.resolve();
  }
}
