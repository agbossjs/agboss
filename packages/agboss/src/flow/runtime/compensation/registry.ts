import type { OutboundCallRepository } from "../../../infrastructure/outbound-call.repository.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../../../infrastructure/execution-tree.repository.js";
import type { FrameworkLog } from "../../../infrastructure/logger.js";
import type { Milliseconds } from "../../../units/index.js";
import { CompensationEntryStatus, type CompensationEntry } from "../../compensation.js";

/**
 * The undoable actions of an application instance's trees, in process (#340 S2): every entry the
 * `compensations` channel gets is mirrored here the moment its step writes it — before LangGraph
 * checkpoints it, so an unwind of a pass that stopped before the write still sees it — and the
 * order they succeeded in (`sequence`) is counted per tree across parallel branches. Forgotten
 * when the tree's pass ends; the checkpoint is what outlives it. A queued child that runs on the same instance has a pass and a
 * lease of its own: what it wrote stays until its worker is done with it (#1850).
 *
 * An execution whose automatic unwind ended is sealed (#340 S3 Q-B): an undoable action of it that
 * succeeds afterwards — its body ignored the abort and returned late — is not kept but handed to
 * the seal, which undoes it at once, in process. A seal outlives the tree's pass: it is lifted by
 * its unwind once the execution's last running body returned.
 */

/** Undoes an entry an unwind's seal caught: it opened after the unwind ended. */
export type LateUndo = (entry: CompensationEntry) => void;

/** An ended unwind: which entries it covers and what undoes a late one. */
export interface Seal {
  readonly covers: (entry: CompensationEntry) => boolean;
  readonly undo: LateUndo;
}

/** A queued child whose worker runs on this instance. */
interface ChildAtWork {
  works: number;
  /** The pass of its tree ended here meanwhile. */
  isForgotten: boolean;
}

export class CompensationRegistry {
  readonly #trees = new Map<string, Map<string, CompensationEntry>>();
  readonly #sequences = new Map<string, number>();
  readonly #seals = new Map<string, Set<Seal>>();
  /** The lease each entry of a tree was written under, by the entry's key. */
  readonly #writers = new Map<string, Map<string, string>>();
  /** The queued children at work here, by tree and by their lease. */
  readonly #atWork = new Map<string, Map<string, ChildAtWork>>();

  /**
   * The entries written: each replaces the tree's entry with the same key — except an open one a
   * seal covers, which goes to its seal's undo instead. `scopeKey`: the lease of the step that wrote them.
   */
  write(tree: ExecutionTree, entries: readonly CompensationEntry[], scopeKey?: string): void {
    const key = keyOf(tree);
    const late: [Seal, CompensationEntry][] = [];
    const kept: CompensationEntry[] = [];
    for (const entry of entries) {
      const seal = this.#sealOf(key, entry);
      if (seal === undefined) kept.push(entry);
      else late.push([seal, entry]);
    }
    const known = this.#trees.get(key) ?? new Map<string, CompensationEntry>();
    const writers = this.#writers.get(key) ?? new Map<string, string>();
    for (const entry of kept) {
      known.set(entry.key, entry);
      if (scopeKey !== undefined) writers.set(entry.key, scopeKey);
    }
    this.#writers.set(key, writers);
    this.#trees.set(key, known);
    for (const [seal, entry] of late) seal.undo(entry);
  }

  /** Entries a finish committed, open again: its tree ends without it (#1850). They are no late ones, so no seal takes them. */
  reopen(tree: ExecutionTree, entries: readonly CompensationEntry[]): void {
    const known = this.#trees.get(keyOf(tree));
    for (const entry of entries) known?.set(entry.key, entry);
  }

  /** The tree's entries that `matches` keeps, in the order they were first written. */
  entriesOf(
    tree: ExecutionTree,
    matches: (entry: CompensationEntry) => boolean,
  ): readonly CompensationEntry[] {
    return [...(this.#trees.get(keyOf(tree))?.values() ?? [])].filter(matches);
  }

  /** The next place in the tree's order: after `floor` (the newest its state knows) and every one given. */
  nextSequence(tree: ExecutionTree, floor: number): number {
    const key = keyOf(tree);
    const next = Math.max(this.#sequences.get(key) ?? 0, floor) + 1;
    this.#sequences.set(key, next);
    return next;
  }

  /**
   * An unwind of the entries `covers` keeps ended: a later open one goes to `undo`. Returns the
   * lift — called once the executions it covers have no running body left.
   */
  seal(tree: ExecutionTree, covers: Seal["covers"], undo: LateUndo): () => void {
    const key = keyOf(tree);
    const seal: Seal = { covers, undo };
    const seals = this.#seals.get(key) ?? new Set<Seal>();
    seals.add(seal);
    this.#seals.set(key, seals);
    return (): void => {
      seals.delete(seal);
      if (seals.size === 0 && this.#seals.get(key) === seals) this.#seals.delete(key);
    };
  }

  /** How many trees hold a seal now: a lift of a tree's last one leaves nothing behind (#633). */
  get sealedTrees(): number {
    return this.#seals.size;
  }

  /** The worker of a queued child has work, under the child's lease `scopeKey`; the function says that it is done with it. */
  enterChild(tree: ExecutionTree, scopeKey: string): () => void {
    const key = keyOf(tree);
    const children = this.#atWork.get(key) ?? new Map<string, ChildAtWork>();
    const child = children.get(scopeKey) ?? { works: 0, isForgotten: false };
    child.works += 1;
    this.#atWork.set(key, children.set(scopeKey, child));
    return (): void => {
      child.works -= 1;
      if (child.works > 0) return;
      children.delete(scopeKey);
      if (children.size === 0 && this.#atWork.get(key) === children) this.#atWork.delete(key);
      if (child.isForgotten) this.#drop(key, (writer) => writer === scopeKey);
    };
  }

  /**
   * The tree's pass ended: its entries live on in its checkpoint only (its seals stay). What a queued child at work here wrote
   * may not be in one yet: it goes when its worker is done.
   */
  forget(tree: ExecutionTree): void {
    const key = keyOf(tree);
    const children = this.#atWork.get(key);
    for (const child of children?.values() ?? []) child.isForgotten = true;
    this.#drop(key, (writer) => writer === undefined || children?.has(writer) !== true);
  }

  /** Drops the tree's entries whose writer `isGone` names, and what is counted of the tree with the last one. */
  #drop(key: string, isGone: (writer: string | undefined) => boolean): void {
    const known = this.#trees.get(key) ?? new Map<string, CompensationEntry>();
    const writers = this.#writers.get(key);
    const gone = [...known.keys()].filter((entry) => isGone(writers?.get(entry)));
    for (const entry of gone) {
      known.delete(entry);
      writers?.delete(entry);
    }
    if (known.size > 0) return;
    this.#trees.delete(key);
    this.#writers.delete(key);
    this.#sequences.delete(key);
  }

  #sealOf(key: string, entry: CompensationEntry): Seal | undefined {
    if (entry.status !== CompensationEntryStatus.Open) return undefined;
    return [...(this.#seals.get(key) ?? [])].find((seal) => seal.covers(entry));
  }
}

const keyOf = (tree: ExecutionTree): string => `${tree.tenantId}\u0000${tree.rootExecutionId}`;

/** What an application instance gives its graphs for compensation (#340). */
export interface CompensationParts {
  /** `@Application({ compensationTimeout })`: each automatic undo's bound, and the wait before. */
  readonly timeout: Milliseconds;
  /**
   * `@Application({ executionLimits: { shutdownTimeout } })` (#1341b): the bound of one step's
   * `onInterrupted` cleanups, all together.
   */
  readonly interruptTimeout?: Milliseconds | undefined;
  readonly registry: CompensationRegistry;
  /** Where an unwind reports what it could not do (a body still running, a late undo that failed). */
  readonly log?: FrameworkLog | undefined;
  /**
   * The application's tree keys (#340 PR 4): where an automatic undo marks itself under way and
   * each undo done, so another instance finishes an interrupted one; absent = no marks.
   */
  readonly trees?: ExecutionTreeRepository | undefined;
  /** The calls that left the system (#1850): whether a step cut off with its instance is known to have taken no effect. */
  readonly outboundCalls?:
    Pick<OutboundCallRepository, "findAllByTenantIdAndRootExecutionId"> | undefined;
  /**
   * The root's automatic undo of one pass (#340 S7 3), set by the pass's holder: a pass that fails
   * runs it before the root's record is failed; it resolves to the error the record and the call
   * end with. Absent outside a tree's move.
   */
  readonly rootUnwind?: RootUnwind | undefined;
  /**
   * The cancel or stop the tree's durable marks hold, as the error its execution ends with (#1341b),
   * set by the pass's holder; `undefined` when none. A run that reached its finish asks it before it
   * records `answered`: a finish never lands over a durable stop or cancel mark.
   * Rejects when the marks cannot be read.
   */
  readonly interrupted?: (() => Promise<Error | undefined>) | undefined;
  /**
   * The last look before a root's finish is recorded (#1850), set by the pass's holder: what its children left is undone, or
   * it rejects, with a failed undo or a hold. It is given what the root itself keeps.
   */
  readonly nothingLeft?: ((kept: readonly CompensationEntry[]) => Promise<void>) | undefined;
}

/** Undoes a root whose pass failed with `cause`; the error its execution ends with. */
export type RootUnwind = (cause: unknown) => Promise<unknown>;
