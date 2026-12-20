import { refusedIfErased } from "./sqlite-erasure-late.js";
import { scrubbingOn } from "./sqlite-scrub.js";
import { erasingOn, probingOn } from "./sqlite-erase-by-map.js";
import type { DataMap } from "../data-map.js";
import { CHECKPOINT_DATA_MAP } from "../store-data-maps.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import {
  BaseCheckpointSaver,
  copyCheckpoint,
  type CheckpointTuple,
} from "../../langchain-adapter/checkpoints.js";
import { Injectable } from "../../components/decorators.js";
import {
  CHECKPOINT_COLUMNS,
  configOf,
  hasRoot,
  keyOf,
  listQueryOf,
  matchesMetadata,
  writeIndexOf,
} from "./sqlite-checkpoint-rows.js";
import { storedWithWrites, tupleOf } from "./sqlite-checkpoint-tuples.js";
import type { LatestByStepCheckpointSaver } from "../latest-by-step.js";
import { latestRowOf, newestIdOf, rowOf, stepsToRank } from "./sqlite-latest-by-step.js";
import { SqliteConnection, sqliteImplementation } from "./sqlite-connection.js";

/**
 * LangGraph's `BaseCheckpointSaver` on the application's SQLite file (#265 S32, our own on
 * `node:sqlite` — no second driver): checkpoints and pending writes, serialized by `this.serde`,
 * each row tagged with its run's tenant (#261: `configurable.tenant_id`).
 * On the application's `SqliteDriver` storage, with `SqlitePausedExecutionRepository`, a
 * pause survives a restart and is resumed on any instance; recovery continues a `running` tree from
 * its last checkpoint. Ecosystem savers (`PostgresSaver`, …) plug in the same way.
 */
@Injectable({ deps: [SqliteConnection] })
export class SqliteCheckpointSaver
  extends BaseCheckpointSaver
  implements LatestByStepCheckpointSaver
{
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = CHECKPOINT_DATA_MAP;

  constructor(private readonly connection: SqliteConnection) {
    super();
  }

  /** One `SELECT 1` on the file (#300): what `app.checkReadiness()` asks of the checkpoint saver. */
  ping(): Promise<void> {
    return this.connection.ping();
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const { threadId, namespace, checkpointId } = keyOf(config, "getTuple");
    const row = this.connection.database
      .prepare(
        checkpointId === undefined
          ? `SELECT ${CHECKPOINT_COLUMNS} FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = ?
             ORDER BY checkpoint_id DESC LIMIT 1`
          : `SELECT ${CHECKPOINT_COLUMNS} FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`,
      )
      .get(...[threadId, namespace, ...(checkpointId === undefined ? [] : [checkpointId])]);
    // the row and its writes in one group, before any await: decoding them reads no more rows
    return row === undefined
      ? undefined
      : tupleOf(this.serde, storedWithWrites(this.connection.database, row));
  }

  async latestByStep(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const key = keyOf(config, "latestByStep");
    const toRank = stepsToRank(this.connection, key);
    // rows whose step SQL cannot read: the winner by the serde, then only its whole row (#1144)
    if (toRank === undefined) {
      const row = latestRowOf(this.connection, key);
      return row === undefined
        ? undefined
        : tupleOf(this.serde, storedWithWrites(this.connection.database, row));
    }
    const id = await newestIdOf(this.serde, toRank);
    if (id === undefined) return undefined;
    // after the await the gate no longer covers this call: the winner's rows are served again
    const found = await this.connection.serve(() => {
      const row = rowOf(this.connection, key, id);
      return row === undefined ? undefined : storedWithWrites(this.connection.database, row);
    });
    return found === undefined ? undefined : tupleOf(this.serde, found);
  }

  async *list(
    config: RunnableConfig,
    options: NonNullable<Parameters<BaseCheckpointSaver["list"]>[1]> = {},
  ): AsyncGenerator<CheckpointTuple> {
    const { where, params } = listQueryOf(config, options);
    // a stream has no part the gate covers: every group of reads is served (sqlite-served.ts)
    const rows = await this.connection.serve(() =>
      this.connection.database
        .prepare(
          `SELECT ${CHECKPOINT_COLUMNS} FROM checkpoints ${where} ORDER BY checkpoint_id DESC`,
        )
        .all(...params),
    );
    let left = options.limit ?? Number.POSITIVE_INFINITY;
    for (const row of rows) {
      if (left <= 0) return;
      const tuple = await tupleOf(
        this.serde,
        await this.connection.serve(() => storedWithWrites(this.connection.database, row)),
      );
      if (!matchesMetadata(tuple, options)) continue;
      left -= 1;
      yield tuple;
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Parameters<BaseCheckpointSaver["put"]>[1],
    metadata: Parameters<BaseCheckpointSaver["put"]>[2],
  ): Promise<RunnableConfig> {
    const { tenantId, threadId, namespace, checkpointId: parentId, ...key } = keyOf(config, "put");
    const rootId = this.#rootOf(config, threadId, key.rootId);
    const [[checkpointType, dumped], [metadataType, dumpedMetadata]] = await Promise.all([
      this.serde.dumpsTyped(copyCheckpoint(checkpoint)),
      this.serde.dumpsTyped(metadata),
    ]);
    // after the serde's await the gate no longer covers this call: the write is served again
    await this.connection.serve(() => {
      this.connection.transaction(() => {
        refusedIfErased(
          this.connection.database,
          { tenantId, rootExecutionId: rootId },
          "putCheckpoint",
        );
        this.connection.database
          .prepare(
            `INSERT OR REPLACE INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id,
             parent_checkpoint_id, checkpoint_type, checkpoint, metadata_type, metadata, tenant_id, root_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            threadId,
            namespace,
            checkpoint.id,
            parentId ?? null,
            checkpointType,
            dumped,
            metadataType,
            dumpedMetadata,
            tenantId,
            rootId,
          );
      });
    });
    return configOf(threadId, namespace, checkpoint.id, config);
  }

  async putWrites(
    ...[config, writes, taskId]: Parameters<BaseCheckpointSaver["putWrites"]>
  ): Promise<void> {
    const { tenantId, threadId, namespace, checkpointId, ...key } = keyOf(config, "putWrites");
    if (checkpointId === undefined) {
      throw new Error("SqliteCheckpointSaver.putWrites: the config has no checkpoint_id");
    }
    const rootId = this.#rootOf(config, threadId, key.rootId);
    const dumped = await Promise.all(
      writes.map(async ([channel, value], position) => {
        const [type, bytes] = await this.serde.dumpsTyped(value);
        return { channel, index: writeIndexOf(channel, position), type, bytes };
      }),
    );
    const { database } = this.connection;
    // after the serde's await: served again, never inside another's open runOnce
    await this.connection.serve(() => {
      this.connection.transaction(() => {
        refusedIfErased(database, { tenantId, rootExecutionId: rootId }, "putCheckpointWrites");
        for (const write of dumped) {
          // a regular write is kept as first written; a special one (an error, …) replaces its own
          const conflict =
            write.index >= 0
              ? "DO NOTHING"
              : "DO UPDATE SET channel = excluded.channel, value_type = excluded.value_type, value = excluded.value";
          database
            .prepare(
              `INSERT INTO checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx,
               channel, value_type, value, tenant_id, root_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (thread_id, checkpoint_ns, checkpoint_id, task_id, idx) ${conflict}`,
            )
            .run(
              threadId,
              namespace,
              checkpointId,
              taskId,
              write.index,
              write.channel,
              write.type,
              write.bytes,
              tenantId,
              rootId,
            );
        }
      });
    });
  }

  /**
   * The tree a thread's rows belong to: the one the config names, else the one the thread's rows
   * already store (the config `put` returns names no root, and a thread's tree never changes),
   * else the thread's first segment.
   */
  #rootOf(config: RunnableConfig, threadId: string, derived: string): string {
    if (hasRoot(config)) return derived;
    const row = this.connection.database
      .prepare("SELECT root_id FROM checkpoints WHERE thread_id = ? LIMIT 1")
      .get(threadId);
    return typeof row?.root_id === "string" ? row.root_id : derived;
  }

  /** The thread and every thread of the tree it roots (#1321d): by the stored `root_id`, never by a range of ids. */
  deleteThread(threadId: string): Promise<void> {
    const { database } = this.connection;
    const where = "thread_id = ? OR root_id = ?";
    this.connection.transaction(() => {
      database.prepare(`DELETE FROM checkpoint_writes WHERE ${where}`).run(threadId, threadId);
      database.prepare(`DELETE FROM checkpoints WHERE ${where}`).run(threadId, threadId);
    });
    return Promise.resolve();
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection, CHECKPOINT_DATA_MAP);

  /** Whether the file still holds data of an ended tree (#1689): its data map's keys, one read. */
  readonly holdsDataOf = probingOn(() => this.connection, CHECKPOINT_DATA_MAP);

  /** Clears the file's write-ahead log of what an erasure overwrote (#1471 AC7). */
  readonly scrubStorage = scrubbingOn(() => this.connection);
}

sqliteImplementation(SqliteCheckpointSaver);
