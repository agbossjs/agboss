import type { WakeAnswered } from "../app/answered-wake.js";
import type { Turn } from "../turns/index.js";
import { seconds } from "../units/index.js";
import type { Clock } from "./clock.js";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "./execution-record.repository.js";

/**
 * The trees this instance is asked to continue now (#1614): `app.enqueueResume` recorded an answer here, and the instance
 * also runs the recovery sweep, so the tree does not wait up to `SWEEP_EVERY` for its next look. One tree is read, not every
 * running one, and it is continued exactly as the sweep continues it: under its lease, within the free step slots, once.
 */

/** The root of a tree with an answer nobody took yet. */
export interface AnsweredRoot {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/**
 * How soon a tree that could not be continued is looked at once more: its holder was between its last look for answers and the
 * release of its lease, or no step slot was free. After that the sweep
 * has it, which starts one batch as large as the free slots at each look: of a burst, not every answer is reached at the next one.
 */
export const WAKE_RECHECK = seconds(1);

/** One recovery of a record: the one just started, or the one that was at work already. */
export interface StartedRecovery {
  readonly done: Promise<void>;
  readonly isJoined: boolean;
}

export interface RootWakeSources {
  readonly records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">;
  readonly clock: Pick<Clock, "sleep">;
  /** Aborted at the first step of the instance's stop. */
  readonly stopped: AbortSignal;
  /** Each workflow's wake of a `paused` root beside an untaken answer (#1187), by bundle. */
  readonly wakes?: ReadonlyMap<string, WakeAnswered> | undefined;
  /** The record's recovery; `undefined` when this instance does not start it now. */
  readonly recover: (record: Turn) => StartedRecovery | undefined;
  /** Where a wake-up that failed is told. */
  readonly report: (root: AnsweredRoot, error: unknown) => void;
}

const RUNNING: string = ExecutionRecordStatus.Running;
const RESTING: string = ExecutionRecordStatus.Paused;

/** The wake-ups at work on one instance. */
export class RootWakes {
  readonly #atWork = new Set<Promise<void>>();

  constructor(private readonly sources: RootWakeSources) {}

  /** Starts the tree's continuation and returns at once; a failure is told, never thrown. */
  wake(root: AnsweredRoot): void {
    if (this.sources.stopped.aborted) return;
    const work = this.#continued(root)
      .catch((error: unknown) => {
        this.sources.report(root, error);
      })
      .finally(() => {
        this.#atWork.delete(work);
      });
    this.#atWork.add(work);
  }

  /** Resolves when the wake-ups at work have ended. */
  async settled(): Promise<void> {
    await Promise.all(this.#atWork);
  }

  async #continued(root: AnsweredRoot): Promise<void> {
    const { clock, stopped } = this.sources;
    if (!(await this.#mayWait(root))) return;
    await clock.sleep(WAKE_RECHECK, stopped);
    if (!stopped.aborted) await this.#mayWait(root);
  }

  /** Continues the tree if it can be; `true` when its answer may still wait. */
  async #mayWait(root: AnsweredRoot): Promise<boolean> {
    const record = await this.#runningRecordOf(root);
    if (record === undefined) return false;
    if (record.status !== RUNNING || this.sources.stopped.aborted) return true;
    const recovery = this.sources.recover(record);
    if (recovery === undefined) return true;
    await recovery.done;
    // a recovery that was at work already may have looked for answers before this one was recorded
    return recovery.isJoined || (await this.#recordOf(root))?.status === RUNNING;
  }

  /**
   * The root's record; one that rests beside the answer (its first pass came to rest while the answer was recorded) is marked
   * `running` under its lease first. `undefined`: it ended, or there is none.
   */
  async #runningRecordOf(root: AnsweredRoot): Promise<Turn | undefined> {
    const record = await this.#recordOf(root);
    if (record?.status === RUNNING) return record;
    if (record?.status !== RESTING) return undefined;
    const isWoken = await this.sources.wakes?.get(record.workflow)?.(record);
    return isWoken === true ? this.#recordOf(root) : record;
  }

  #recordOf({ tenantId, rootExecutionId }: AnsweredRoot): Promise<Turn | undefined> {
    return this.sources.records.findByTenantIdAndRunId(tenantId, rootExecutionId);
  }
}
