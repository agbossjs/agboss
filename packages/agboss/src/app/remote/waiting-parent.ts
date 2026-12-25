import type { ChildOfTree, ChildTree } from "../../flow/runtime/remote/child-tree.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../../infrastructure/clock.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import type { ExecutionLeases } from "../execution-leases.js";
import { treeRefusalOf } from "./tree-refusal.js";

/** How old the marks a waiting parent looks at may be: every parent looks at its child's row once a second. */
const SEEN_FOR: Milliseconds = seconds(1);

type Refusal = ReturnType<typeof treeRefusalOf>;

/** The marks of the trees whose children are waited for: read once a second for a tree, however many of its children that are. */
class SeenRefusals {
  readonly #seen = new Map<string, { readonly at: number; readonly refusal: Refusal }>();

  constructor(
    private readonly clock: Pick<Clock, "now">,
    private readonly read: (child: ChildOfTree) => Refusal,
  ) {}

  of(child: ChildOfTree): Refusal {
    const now = this.clock.now().getTime();
    for (const [key, { at }] of this.#seen) if (now - at >= SEEN_FOR) this.#seen.delete(key);
    const key = treeKeyOf(child.tenantId, child.rootExecutionId);
    const seen = this.#seen.get(key);
    if (seen !== undefined) return seen.refusal;
    const refusal = this.read(child);
    this.#seen.set(key, { at: now, refusal });
    return refusal;
  }
}

/** What a parent waiting for a remote child asks of the child's tree (#1859), on this instance's stores. */
export function childTreeOf(parts: {
  readonly leases: Pick<ExecutionLeases, "markedOf">;
  readonly clock: Pick<Clock, "now">;
  /** Whether no worker runs a claimed child (#1882). One that claims it meanwhile reads the marks before its first step. */
  readonly isIdle: (row: QueuedChildExecution) => Promise<boolean>;
}): ChildTree {
  const refusalOf = (child: ChildOfTree): Refusal => treeRefusalOf(parts.leases, child);
  const seen = new SeenRefusals(parts.clock, refusalOf);
  return {
    refusalOf,
    seenRefusalOf: (child) => seen.of(child),
    isAtRest: async (row) =>
      row.status === ExecutionRecordStatus.Queued || (await parts.isIdle(row)),
  };
}
