import type { BuiltApp } from "../app/create-app.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { Turn } from "../turns/index.js";
import type { WakeRefuser } from "./wake-refuser.js";

/** What the sweep does with a root of each workflow, by the name its record has. */
export interface SweptWorkflows {
  /** Continues a running root. */
  readonly workflows: ReadonlyMap<string, BuiltApp["recover"]>;
  /** Finishes the end of an ended root, or of a resting one that was told to end. */
  readonly orphans: ReadonlyMap<string, BuiltApp["closeOrphan"]>;
  /** Wakes a root beside an untaken answer (#1187). */
  readonly wakes: ReadonlyMap<string, BuiltApp["wakeAnswered"]>;
  /** Wakes a parked root an unpause died on (#1341c). */
  readonly parked: ReadonlyMap<string, BuiltApp["wakeParked"]>;
}

const AT_WORK: readonly string[] = [
  ExecutionRecordStatus.Queued,
  ExecutionRecordStatus.Running,
  ExecutionRecordStatus.Paused,
];

/** The sweep's work on the roots, each attempt's refusal kept (#786): what failed or is another build's is not demand at once again. */
export function refusingSweepOf(
  workflows: readonly BuiltApp[],
  refuser: WakeRefuser,
  signal: AbortSignal,
): SweptWorkflows {
  const byName = <T>(of: (workflow: BuiltApp) => T): ReadonlyMap<string, T> =>
    new Map(workflows.map((one) => [one.deps.config.name, of(one)]));
  const attempted = <T>(record: Turn, work: () => Promise<T>): Promise<T> => {
    const { runId, tenantId, status } = record;
    if (runId === null) return work();
    const isEnded = !AT_WORK.includes(status);
    return refuser.attempted({ tenantId, rootExecutionId: runId }, { signal, isEnded }, work);
  };
  return {
    workflows: byName(
      ({ recover }) =>
        (record, stop) =>
          attempted(record, () => recover(record, stop)),
    ),
    orphans: byName(
      ({ closeOrphan }) =>
        (record) =>
          attempted(record, () => closeOrphan(record)),
    ),
    wakes: byName(
      ({ wakeAnswered }) =>
        (record) =>
          attempted(record, () => wakeAnswered(record)),
    ),
    parked: byName(
      ({ wakeParked }) =>
        (record) =>
          attempted(record, () => wakeParked(record)),
    ),
  };
}
