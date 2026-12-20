import { nameOf } from "../../components/name-of.js";
import type { ActionEndEvent } from "../../core/observability.js";
import { CompensationReason, CompensationStatus } from "../../flow/compensation.js";
import type { CompensationEndEvent } from "../../flow/observers/compensation-events.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { FuzzedCompensation } from "./fuzz-types.js";

/**
 * What one fuzzed run did with its undoable actions (#1623), seen through the public observer hooks:
 * each undoable action's success in order (its `sequence`), each committer that ran, and each undo
 * that ran — what the LIFO and dangling checks read.
 */

/** One undoable action's success. */
interface Opened {
  readonly key: string;
  readonly action: string;
  readonly committer: string | undefined;
  readonly compensator: string;
  readonly sequence: number;
  isCommitted: boolean;
}

/** An undo the run saw end. */
export interface SeenUndo extends FuzzedCompensation {
  readonly key: string;
  readonly status: CompensationStatus;
}

/** An undoable node's undo and committer, by name. */
interface UndoNames {
  readonly compensator: string;
  readonly committer: string | undefined;
}

/** The undoable nodes of the graphs, by node id. */
function undoableOf(graphs: readonly RuntimeGraph[]): ReadonlyMap<string, UndoNames> {
  const out = new Map<string, UndoNames>();
  for (const graph of graphs)
    for (const node of graph.nodes.values()) {
      const { declaration } = node;
      if (declaration.kind !== ComponentKind.Action) continue;
      const { compensateWith, committedBy } = declaration.options;
      if (compensateWith !== undefined)
        out.set(node.id, {
          compensator: nameOf(compensateWith),
          committer: committedBy === undefined ? undefined : nameOf(committedBy),
        });
    }
  return out;
}

/** The observer of one run (registered as an `ExecutionObserver` of each instance). */
export class UndoLedger {
  #undoable: ReadonlyMap<string, UndoNames> | undefined;
  readonly #opened: Opened[] = [];
  readonly undos: SeenUndo[] = [];

  /** `graphs` is read at the first event: the environment's graphs exist only once it is built. */
  constructor(private readonly graphs: () => readonly RuntimeGraph[]) {}

  #undoableNode(nodeId: string): UndoNames | undefined {
    this.#undoable ??= undoableOf(this.graphs());
    return this.#undoable.get(nodeId);
  }

  onActionEnd(event: ActionEndEvent): void {
    const { nodeId, idempotencyKey, component, compensates } = event.step;
    // an automatic undo is its own event (`onCompensationEnd`); a side path's is an ordinary step
    if (compensates !== undefined) return;
    const open = this.#opened.filter(
      (opened) => !opened.isCommitted && !this.#isUndone(opened.key),
    );
    for (const opened of open) if (opened.committer === component.name) opened.isCommitted = true;
    const undone = open.findLast((opened) => opened.compensator === component.name);
    if (undone !== undefined) this.#sidePathUndo(undone, component.name);
    const names = this.#undoableNode(nodeId);
    if (names === undefined) return;
    this.#opened.push({
      key: idempotencyKey,
      action: nodeId,
      ...names,
      sequence: this.#opened.length + 1,
      isCommitted: false,
    });
  }

  /** A side path's undo action closed `opened` (newest of its kind first). */
  #sidePathUndo(opened: Opened, compensator: string): void {
    this.undos.push({
      key: opened.key,
      action: opened.action,
      compensator,
      reason: CompensationReason.SidePath,
      status: CompensationStatus.Compensated,
      sequence: opened.sequence,
    });
  }

  onCompensationEnd(event: CompensationEndEvent): void {
    const key = event.compensated.idempotencyKey;
    this.undos.push({
      key,
      action: event.compensated.nodeId,
      compensator: event.step.component.name,
      reason: event.reason,
      status: event.status,
      sequence: this.#opened.find((opened) => opened.key === key)?.sequence ?? 0,
    });
  }

  #isUndone(key: string): boolean {
    return this.undos.some((undo) => undo.key === key);
  }

  /** The undoable successes neither committed nor undone: what a run that ended without a finish left. */
  dangling(): readonly { readonly action: string; readonly sequence: number }[] {
    return this.#opened.filter((opened) => !opened.isCommitted && !this.#isUndone(opened.key));
  }

  /** Whether `status` is an undo that failed. */
  static isFailed(undo: SeenUndo): boolean {
    return undo.status === CompensationStatus.Failed;
  }
}
