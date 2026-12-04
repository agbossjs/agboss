import { ErasureKind, type ErasureTarget, type StoreErasure } from "./execution-erasure.js";
import type { InMemoryPauseBook } from "./in-memory-pause-book.js";
import type { PauseRecord } from "./pause-record.js";

/** What the in-memory pause store lets its erasure reach. */
export interface PauseParts {
  readonly pauses: () => PauseRecord[];
  readonly book: Pick<InMemoryPauseBook, "remove">;
  readonly runs: (tenantId: string, isIn: (threadId: string) => boolean) => number;
}

/**
 * The erasure of the in-memory pause store (#1471, ADR-0037): the pauses of the scope's trees with their
 * notices, and the paused runs of its threads — a tenant's own, whole.
 */
export async function erasedPauses(
  target: ErasureTarget,
  parts: PauseParts,
): Promise<StoreErasure> {
  const { scope } = target;
  const everything = scope.kind === ErasureKind.Tenant;
  const { roots, threads } = everything ? { roots: [], threads: [] } : await target.keys();
  const isRoot = new Set(roots);
  const isThread = new Set(threads);
  const pauses = parts
    .pauses()
    .filter(
      (pause) =>
        pause.tenantId === scope.tenantId && (everything || isRoot.has(pause.rootExecutionId)),
    );
  parts.book.remove(pauses);
  const runs = parts.runs(scope.tenantId, (threadId) => everything || isThread.has(threadId));
  return {
    erased: { pauses: pauses.length, pause_notices: pauses.length, paused_executions: runs },
    tombstoned: {},
    cleared: {},
    notSelected: [],
  };
}
