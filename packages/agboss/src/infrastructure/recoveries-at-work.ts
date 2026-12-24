import { isHandedOver } from "../app/handed-over.js";
import { problemOf, type RecoverRoot, type RecoveryProblem } from "../app/recover-root.js";
import { claimRoomOf, type StepCapacity } from "../app/step-slots.js";
import { remoteChildSignals } from "../flow/runtime/remote/remote-child-signals.js";
import type { Turn } from "../turns/index.js";
import { treeKeyOf } from "./in-memory-database.js";
import type { StartedRecovery } from "./root-wakes.js";

export interface RecoveriesSources {
  /** Each workflow's recovery by its name. */
  readonly workflows: ReadonlyMap<string, RecoverRoot>;
  /** Stops the recoveries in flight like the app's other executions (the shutdown timeout). */
  readonly signal: AbortSignal;
  /** The instance's step slots (#332); absent = no cap. */
  readonly capacity?: StepCapacity | undefined;
  readonly log: (problem: RecoveryProblem) => void;
  /** Told whenever one ends: the room it leaves is the next answered tree's (#1614). */
  readonly onEnded: () => void;
}

/** A recovery this instance started: the tree, and its end. */
interface RecoveryAtWork extends Omit<StartedRecovery, "isJoined"> {
  readonly tenantId: string;
  readonly executionId: string;
}

/** The recoveries one instance has at work, whoever asked for them: the sweep, or an answer (#1614). One per record. */
export class RecoveriesAtWork {
  /** By record: one whose tree holds no step slot yet is about to take one. */
  readonly #inFlight = new Map<string, RecoveryAtWork>();

  constructor(private readonly sources: RecoveriesSources) {}

  /**
   * How many more may start: the free step slots, less the recoveries that take one next. One that only waits for remote children takes
   * none until they end: as many of those as there are slots would otherwise keep every answer waiting for the sweep.
   */
  room(): number {
    const working = [...this.#inFlight.values()].filter(
      ({ tenantId, executionId }) =>
        !remoteChildSignals.isParentWaiting(treeKeyOf(tenantId, executionId)),
    );
    return claimRoomOf(this.sources.capacity, working);
  }

  /** The recovery of a root woken by its answer: the one at work, or one started now; `undefined`: another application's. */
  joined(record: Turn): StartedRecovery | undefined {
    const atWork = this.#inFlight.get(record.id);
    if (atWork !== undefined) return { ...atWork, isJoined: true };
    this.start(record);
    const started = this.#inFlight.get(record.id);
    return started && { ...started, isJoined: false };
  }

  /** Starts the record's recovery; `false` when it is not this instance's to start now. */
  start(record: Turn): boolean {
    const recoverRoot = this.sources.workflows.get(record.workflow);
    // another application's record on a shared store, or one already being continued here
    if (recoverRoot === undefined || this.#inFlight.has(record.id)) return false;
    let isTaken = false;
    let onTaken = (): void => undefined;
    const taken = new Promise<void>((resolve) => {
      onTaken = () => {
        isTaken = true;
        resolve();
      };
    });
    const done = recoverRoot(record, this.sources.signal, onTaken)
      .catch((error: unknown) => {
        if (!isHandedOver(error)) this.sources.log(problemOf(record, error));
      })
      .finally(() => {
        this.#inFlight.delete(record.id);
        this.sources.onEnded();
      });
    const { tenantId, runId } = record;
    const settled = Promise.race([taken, done]);
    const ends = { settled, done, isTaken: () => isTaken };
    this.#inFlight.set(record.id, { tenantId, executionId: runId ?? record.id, ...ends });
    return true;
  }

  /** Resolves when those at work now have ended. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.#inFlight.values()].map(({ done }) => done));
  }
}
