import type { ProbedTree } from "./tree-data-probe.js";
import type { ErasureTarget, StoreErasure } from "./execution-erasure.js";
import type { DataMap } from "./data-map.js";
import { CHECKPOINT_DATA_MAP } from "./store-data-maps.js";
import type { RunnableConfig } from "../langchain-adapter/runnables.js";
import { MemorySaver, type CheckpointTuple } from "../langchain-adapter/checkpoints.js";
import type { CheckpointListOptions } from "./in-memory-checkpoint-order.js";
import { Injectable } from "../components/decorators.js";
import {
  compareCodePoints,
  newestFirstOrder,
  NO_STEP,
  stepOf,
  type LatestByStepCheckpointSaver,
} from "./latest-by-step.js";
import { erasedWriteOf } from "./erasure-write.js";
import {
  ROOT_EXECUTION_ID_KEY,
  rootExecutionIdOf,
  tenantAndRootOf,
  tenantIdOf,
} from "./checkpoint-threads.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "./in-memory-database.js";
import { refusedIfGoneInMemory } from "./in-memory-erasure-late.js";
import { newestFirstByCodePoint } from "./in-memory-checkpoint-order.js";

/** The steps of a thread's namespace by checkpoint id, and the newest by `(step, id)` of them. */
class StepIndex {
  readonly #steps = new Map<string, number>();
  #newest: string | undefined;

  get newest(): string | undefined {
    return this.#newest;
  }

  /** Notes `id` put at `step`; the newest is found again only when the newest was put again. */
  note(id: string, step: number): void {
    this.#steps.set(id, step);
    const known = this.#newest;
    if (known === undefined || newestFirstOrder(this.#entry(id), this.#entry(known)) < 0)
      this.#newest = id;
    else if (known === id)
      // the newest was put again, maybe lower: the best of the namespace's ids is the newest now
      this.#newest = [...this.#steps.keys()].reduce((best, each) =>
        newestFirstOrder(this.#entry(each), this.#entry(best)) < 0 ? each : best,
      );
  }

  #entry(id: string): { step: number; id: string } {
    return { step: this.#steps.get(id) ?? NO_STEP, id };
  }
}

const place = (config: RunnableConfig): [string, string] => [
  String(config.configurable?.thread_id),
  String(config.configurable?.checkpoint_ns ?? ""),
];

/** The default checkpointer: LangGraph's `MemorySaver` — a pause is lost on restart. */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryCheckpointSaver extends MemorySaver implements LatestByStepCheckpointSaver {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = CHECKPOINT_DATA_MAP;

  /** Each thread's namespaces' step indexes (#962), kept by `put`. */
  readonly #threads = new Map<string, Map<string, StepIndex>>();
  /** Each thread's tree: its root execution id, kept with its first checkpoint or write (#1321d). */
  readonly #roots = new Map<string, string>();
  /** The threads and trees an erasure took (#1471): a write that comes later for one of them is refused. */
  readonly #erased = new Map<string, string>();

  /**
   * `database` is the application instance's: a write of a tree whose fence row is being or was collected (#1689), or was
   * erased, is refused by the marks it keeps. A saver built by hand without one refuses what its own erasure took.
   */
  constructor(
    private readonly database?: InMemoryDatabase,
    serde?: ConstructorParameters<typeof MemorySaver>[0],
  ) {
    super(serde);
  }

  /** The write's admission, in one synchronous step: refused when its tree is gone, else its thread noted as the tree's. */
  #admit(config: RunnableConfig, writer: string): void {
    this.#refuseErased(config, writer);
    if (this.database !== undefined) {
      const tenantId = tenantIdOf(config.configurable) ?? "default";
      const tree = { tenantId, rootExecutionId: this.#rootOf(config) };
      refusedIfGoneInMemory(this.database, tree, writer);
    }
    // #1689: noted before `super` awaits, so a GC that marks the tree while the write is under way finds it held
    this.#noteRoot(config);
  }

  #rootOf(config: RunnableConfig): string {
    const [thread] = place(config);
    return rootExecutionIdOf(config.configurable) ?? this.#roots.get(thread) ?? thread;
  }

  #refuseErased(config: RunnableConfig, writer: string): void {
    const [thread] = place(config);
    const root = this.#rootOf(config);
    const tenantId = this.#erased.get(thread) ?? this.#erased.get(root);
    if (tenantId !== undefined) throw erasedWriteOf({ tenantId, rootExecutionId: root }, writer);
  }

  /**
   * `super`'s write awaits before it stores, so an erasure can complete inside it: it fails on the thread the erasure
   * took, or lands after it. Either way the write is refused, and what landed is taken back.
   */
  async #bracketed<T>(config: RunnableConfig, writer: string, write: () => Promise<T>): Promise<T> {
    this.#admit(config, writer);
    let written: T;
    try {
      written = await write();
    } catch (error) {
      this.#refuseErased(config, writer);
      throw error;
    }
    try {
      this.#refuseErased(config, writer);
    } catch (error) {
      await super.deleteThread(place(config)[0]);
      this.#threads.delete(place(config)[0]);
      throw error;
    }
    return written;
  }

  #noteRoot(config: RunnableConfig): void {
    const [thread] = place(config);
    // the config's own root wins; the config `put` returns names none, so a thread keeps the one it had
    if (
      typeof config.configurable?.[ROOT_EXECUTION_ID_KEY] === "string" ||
      !this.#roots.has(thread)
    )
      this.#roots.set(thread, rootExecutionIdOf(config.configurable) ?? thread);
  }

  override async putWrites(
    ...[config, ...rest]: Parameters<MemorySaver["putWrites"]>
  ): Promise<void> {
    tenantAndRootOf(config.configurable); // a tenant that is present and invalid fails closed
    await this.#bracketed(config, "putCheckpointWrites", () => super.putWrites(config, ...rest));
  }

  override async put(
    ...[config, checkpoint, metadata]: Parameters<MemorySaver["put"]>
  ): Promise<RunnableConfig> {
    const named = tenantAndRootOf(config.configurable); // a tenant that is present and invalid fails closed
    const stored = await this.#bracketed(config, "putCheckpoint", () =>
      super.put(config, checkpoint, metadata),
    );
    const [thread, namespace] = place(config);
    const namespaces = this.#threads.get(thread) ?? new Map<string, StepIndex>();
    this.#threads.set(thread, namespaces);
    const index = namespaces.get(namespace) ?? new StepIndex();
    namespaces.set(namespace, index);
    index.note(checkpoint.id, stepOf(metadata));
    return { configurable: { ...stored.configurable, ...named } };
  }

  /**
   * Whether the saver holds a checkpoint of an ended tree (#1689): a thread its erasure would take for the tree — rooted at
   * it, or named by its root or the thread asked. It keeps no tenant per thread, so another tenant's same ids count too: the
   * answer errs on holding.
   */
  holdsDataOf(tree: ProbedTree): Promise<boolean> {
    const named = new Set([
      tree.rootExecutionId,
      ...(tree.threadId === undefined ? [] : [tree.threadId]),
    ]);
    return Promise.resolve(
      [...this.#roots].some(([thread, root]) => root === tree.rootExecutionId || named.has(thread)),
    );
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037): the threads of its trees, whole. */
  async eraseData(target: ErasureTarget): Promise<StoreErasure> {
    const { roots, threads } = await target.keys();
    const isRoot = new Set(roots);
    const isThread = new Set(threads);
    const doomed = [...this.#roots]
      .filter(([thread, root]) => isRoot.has(root) || isThread.has(thread) || isRoot.has(thread))
      .map(([thread]) => thread);
    for (const thread of doomed) await this.deleteThread(thread);
    for (const each of [...doomed, ...roots]) this.#erased.set(each, target.scope.tenantId);
    return {
      erased: { checkpoints: doomed.length, checkpoint_writes: doomed.length },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    };
  }

  /** The thread and every thread of the tree it roots (#1321d): by the stored root, never by the shape of an id. */
  override async deleteThread(threadId: string): Promise<void> {
    const doomed = [...this.#roots].filter(([, root]) => root === threadId).map(([each]) => each);
    for (const each of new Set([threadId, ...doomed])) {
      await super.deleteThread(each);
      this.#threads.delete(each);
      this.#roots.delete(each);
    }
  }

  /**
   * Without a `checkpoint_id`, the thread's greatest id by code point (#1143): `MemorySaver` sorts ids by UTF-16
   * code unit, which puts an astral id below U+E000..U+FFFF, where the stores order the other way (#1115).
   */
  override async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const configurable = config.configurable;
    if (configurable?.checkpoint_id) return super.getTuple(config);
    const [thread, namespace] = place(config);
    const ids = Object.keys(this.storage[thread]?.[namespace] ?? {});
    if (ids.length === 0) return super.getTuple(config);
    const newest = ids.reduce((best, each) => (compareCodePoints(each, best) > 0 ? each : best));
    const tuple = await super.getTuple({
      configurable: { ...configurable, checkpoint_id: newest },
    });
    return tuple === undefined
      ? undefined
      : {
          ...tuple,
          config: {
            configurable: { thread_id: thread, checkpoint_id: newest, checkpoint_ns: namespace },
          },
        };
  }

  /** `MemorySaver.list`, each thread and namespace newest first by code point (#1143). */
  override list(
    config: RunnableConfig,
    options?: CheckpointListOptions,
  ): AsyncGenerator<CheckpointTuple> {
    const all = super.list(config, { ...options, before: undefined, limit: undefined });
    return newestFirstByCodePoint(all, options);
  }

  /** The newest checkpoint by step of the thread and namespace: one map read, one `getTuple`. */
  latestByStep(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const [thread, namespace] = place(config);
    const newest = this.#threads.get(thread)?.get(namespace)?.newest;
    if (newest === undefined) return Promise.resolve(undefined);
    return this.getTuple({
      configurable: { thread_id: thread, checkpoint_ns: namespace, checkpoint_id: newest },
    });
  }

  /** In memory, always reachable (#300). */
  ping(): Promise<void> {
    return Promise.resolve();
  }
}
