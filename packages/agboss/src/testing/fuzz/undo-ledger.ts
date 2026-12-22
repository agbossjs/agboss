import { nameOf } from "../../components/name-of.js";
import type { Class } from "../../components/injection.js";
import { CompensationReason, CompensationStatus } from "../../flow/compensation.js";
import type { FuzzedCompensation } from "./fuzz-types.js";
import { defined } from "../defined.js";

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

/** What the ledger reads of a step: which node, under which key, by which component, undoing what. */
export interface LedgerStep {
  readonly nodeId: string;
  readonly idempotencyKey: string;
  readonly component: { readonly name: string };
  readonly compensates?: unknown;
}

/** What it reads of an action's end (`onActionEnd`). */
export interface LedgerActionEnd {
  readonly step: LedgerStep;
}

/** What it reads of an undo's end (`onCompensationEnd`). */
export interface LedgerCompensationEnd {
  readonly step: Pick<LedgerStep, "component">;
  readonly compensated: Pick<LedgerStep, "nodeId" | "idempotencyKey">;
  readonly reason: CompensationReason;
  readonly status: CompensationStatus;
}

/** What it reads of a graph: each node's options, where only an action's declare an undo. */
export interface LedgerGraph {
  readonly nodes: ReadonlyMap<string, { readonly declaration: { readonly options: object } }>;
}

/** The options of an undoable action: its undo and, when it has one, its committer. */
interface UndoOptions {
  readonly compensateWith?: Class | undefined;
  readonly committedBy?: Class | undefined;
}

/** An undoable node's undo and committer, by name. */
interface UndoNames {
  readonly compensator: string;
  readonly committer: string | undefined;
}

/** The undoable nodes of the graphs, by node id. */
function undoableOf(graphs: readonly LedgerGraph[]): ReadonlyMap<string, UndoNames> {
  const out = new Map<string, UndoNames>();
  for (const graph of graphs)
    for (const [id, node] of graph.nodes) {
      // another kind of node's options have neither
      const { compensateWith, committedBy } = node.declaration.options as UndoOptions;
      if (compensateWith !== undefined)
        out.set(id, {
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
  constructor(private readonly graphs: () => readonly LedgerGraph[]) {}

  #undoableNode(nodeId: string): UndoNames | undefined {
    this.#undoable ??= undoableOf(this.graphs());
    return this.#undoable.get(nodeId);
  }

  onActionEnd(event: LedgerActionEnd): void {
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

  onCompensationEnd(event: LedgerCompensationEnd): void {
    const key = event.compensated.idempotencyKey;
    this.undos.push({
      key,
      action: event.compensated.nodeId,
      compensator: event.step.component.name,
      reason: event.reason,
      status: event.status,
      // every undoable success of the tree was heard before its undo
      sequence: defined(this.#opened.find((opened) => opened.key === key)).sequence,
    });
  }

  #isUndone(key: string): boolean {
    return this.undos.some((undo) => undo.key === key);
  }

  /** The undoable successes neither committed nor undone: what a run that ended without a finish left. */
  dangling(): readonly { readonly action: string; readonly sequence: number }[] {
    return this.#opened.filter((opened) => !opened.isCommitted && !this.#isUndone(opened.key));
  }
}
