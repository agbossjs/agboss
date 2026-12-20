import { inMemoryProbing, executionTreeRows } from "./in-memory-tree-probe.js";
import { refusedIfErasedInMemory } from "./in-memory-erasure-late.js";
import { stepOf } from "./in-memory-step.js";
import { erasing, erasedExecutionTrees } from "./in-memory-erase.js";
import type { DataMap } from "./data-map.js";
import { EXECUTION_TREE_DATA_MAP } from "./store-data-maps.js";
import { Injectable } from "../components/decorators.js";
import { IN_MEMORY_DATABASE } from "./in-memory-database.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";

/** A value kept under a key of an execution tree: plain JSON, so any store can keep it. */
export type ExecutionTreeValue =
  | string
  | number
  | boolean
  | null
  | readonly ExecutionTreeValue[]
  | { readonly [field: string]: ExecutionTreeValue };

/** The execution tree a key lives in: its tenant and its root execution. */
export interface ExecutionTree {
  /** The tenant of the request (`"default"` when it names none, #261). */
  readonly tenantId: string;
  /** `executionContext.root.executionId` of the request. */
  readonly rootExecutionId: string;
}

/**
 * Infrastructure (#265): the shared state of one request — keys under its root execution, visible
 * to the whole tree of executions at any depth and on any instance, invisible to other requests,
 * removed when the tree finishes, fails or is cancelled (a pause keeps them). Every call names its
 * tree (`saveIfAbsentInTree(tree, …)`, `findByIdInTree(tree, …)`: #1321 removed the unscoped ones, which
 * read the tree from the running execution). Listed only in `@Application({ providers })`; the built-in
 * default is in memory. Your own `extends ExecutionTreeRepository` and implements the three tree-scoped
 * methods.
 */
export abstract class ExecutionTreeRepository {
  /**
   * Whether the store answers (#300): resolves when it is reachable, rejects with why not. One fast
   * round trip (`SELECT 1`, a `PING`), never a scan — `app.checkReadiness()` calls it under a
   * timeout of its own.
   */
  abstract ping(): Promise<void>;
  /** Atomic: of two concurrent calls with one key, exactly one gets `true`. */
  abstract saveIfAbsentInTree(
    tree: ExecutionTree,
    key: string,
    value: ExecutionTreeValue,
  ): Promise<boolean>;

  /** The value under `key` of `tree`; `undefined` when absent. */
  abstract findByIdInTree(
    tree: ExecutionTree,
    key: string,
  ): Promise<ExecutionTreeValue | undefined>;

  /** Removes every key of the tree (the framework calls it when the tree ends). */
  abstract deleteAllInTree(tree: ExecutionTree): Promise<void>;
}

/**
 * The built-in default: the keys in this instance's memory, a copy of each value (as a networked
 * store gives); every operation is one synchronous step, so it is atomic.
 */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryExecutionTreeRepository extends ExecutionTreeRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_TREE_DATA_MAP;

  constructor(private readonly database: InMemoryDatabase) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  saveIfAbsentInTree(
    tree: ExecutionTree,
    key: string,
    value: ExecutionTreeValue,
  ): Promise<boolean> {
    return stepOf(() => {
      refusedIfErasedInMemory(this.database, tree, "saveInTree");
      const treeKey = treeKeyOf(tree.tenantId, tree.rootExecutionId);
      const keys =
        this.database.executionTrees.get(treeKey) ?? new Map<string, ExecutionTreeValue>();
      if (keys.has(key)) return false;
      keys.set(key, structuredClone(value));
      this.database.executionTrees.set(treeKey, keys);
      return true;
    });
  }

  findByIdInTree(tree: ExecutionTree, key: string): Promise<ExecutionTreeValue | undefined> {
    const keys = this.database.executionTrees.get(treeKeyOf(tree.tenantId, tree.rootExecutionId));
    const value = keys?.get(key);
    return Promise.resolve(value === undefined ? undefined : structuredClone(value));
  }

  deleteAllInTree(tree: ExecutionTree): Promise<void> {
    this.database.executionTrees.delete(treeKeyOf(tree.tenantId, tree.rootExecutionId));
    return Promise.resolve();
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedExecutionTrees);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, executionTreeRows);
}
