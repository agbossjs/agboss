import { refusedIfErased } from "./sqlite-erasure-late.js";
import { stepOf } from "../in-memory-step.js";
import { scrubbingOn } from "./sqlite-scrub.js";
import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
import type { DataMap } from "../data-map.js";
import { EXECUTION_TREE_DATA_MAP } from "../store-data-maps.js";
import { z } from "zod";
import { Injectable } from "../../components/decorators.js";
import {
  ExecutionTreeRepository,
  type ExecutionTree,
  type ExecutionTreeValue,
} from "../execution-tree.repository.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";
import { parsedStoredJson } from "../stored-step.js";
import { readStoredRow } from "../../core/stored-json.js";

const ValueRow = z.object({ value: z.string() });

/**
 * `ExecutionTreeRepository` on the application's SQLite file (#265, S32): one row per key of a
 * tree, the value as JSON. `saveIfAbsentInTree` is one `INSERT OR IGNORE` in a `BEGIN IMMEDIATE`
 * transaction, so of two instances on one file saving one key exactly one gets `true`. Listed in
 * the application's `@DatabaseStorage({ driver: SqliteDriver({ path }) })`.
 */
@Injectable({ deps: [SqliteConnection] })
export class SqliteExecutionTreeRepository extends ExecutionTreeRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_TREE_DATA_MAP;

  constructor(private readonly connection: SqliteConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  saveIfAbsentInTree(
    tree: ExecutionTree,
    key: string,
    value: ExecutionTreeValue,
  ): Promise<boolean> {
    const json = JSON.stringify(value);
    return stepOf(() => this.#saved(tree, key, json));
  }

  #saved(tree: ExecutionTree, key: string, json: string): boolean {
    return this.connection.transaction(() => {
      refusedIfErased(this.connection.database, tree, "saveInTree");
      const { changes } = this.connection.database
        .prepare("INSERT OR IGNORE INTO execution_tree_keys VALUES (?, ?, ?, ?)")
        .run(tree.tenantId, tree.rootExecutionId, key, json);
      return Number(changes) === 1;
    });
  }

  findByIdInTree(tree: ExecutionTree, key: string): Promise<ExecutionTreeValue | undefined> {
    const row = this.connection.database
      .prepare(
        `SELECT value FROM execution_tree_keys WHERE tenant_id = ? AND root_execution_id = ?
         AND tree_key = ?`,
      )
      .get(tree.tenantId, tree.rootExecutionId, key);
    if (row === undefined) return Promise.resolve(undefined);
    // any JSON is a tree value: what `JSON.parse` gives is the type, a text nested too deep is unreadable
    return Promise.resolve(
      parsedStoredJson({
        what: "execution tree value",
        text: readStoredRow({
          what: "execution tree value",
          row,
          schema: ValueRow,
          ids: () => ({ key }),
        }).value,
        ids: { key },
      }) as ExecutionTreeValue,
    );
  }

  deleteAllInTree(tree: ExecutionTree): Promise<void> {
    this.connection.database
      .prepare("DELETE FROM execution_tree_keys WHERE tenant_id = ? AND root_execution_id = ?")
      .run(tree.tenantId, tree.rootExecutionId);
    return Promise.resolve();
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, EXECUTION_TREE_DATA_MAP);

  /** Whether the file still holds data of an ended tree (#1689): its data map's keys, one read. */
  readonly holdsDataOf = probingOn(() => this.connection, EXECUTION_TREE_DATA_MAP);

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

sqliteImplementation(SqliteExecutionTreeRepository);
