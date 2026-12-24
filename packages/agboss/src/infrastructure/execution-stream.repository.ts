import { inMemoryProbing, streamRows } from "./in-memory-tree-probe.js";
import type { DataMap } from "./data-map.js";
import { markedStreamsErased } from "./in-memory-erase-marked.js";
import { EXECUTION_STREAM_DATA_MAP } from "./execution-stream-data-map.js";
import { Injectable } from "../components/decorators.js";
import { IN_MEMORY_DATABASE, treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import type { EndedTree } from "./execution-audit-log.repository.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { refusedIfErasedInMemory, refusedIfGoneInMemory } from "./in-memory-erasure-late.js";
import { erasing, erasedExecutionStreams } from "./in-memory-erase.js";
import { stepOf } from "./in-memory-step.js";
import type {
  ExecutionStreamAppendOptions,
  ExecutionStreamSlice,
  ExecutionStreamTreeKey,
  ExecutionStreamWatch,
  SequencedExecutionEvent,
} from "./execution-stream-types.js";

export type * from "./execution-stream-types.js";

/**
 * Infrastructure (#1613): the execution stream — one gapless, monotonically sequenced timeline per execution
 * tree (text deltas, tool calls, steps, pauses, lease takeovers, the end), kept so that any instance can
 * read it from any `afterSequence` cursor: a browser that reconnects to another replica, an `ingress` pod
 * that enqueued a root another pod runs, a tree a lease takeover moved. A ring buffer: a tree keeps at most
 * `maxEventsPerTree` events, the oldest trimmed (the reader is told with `firstAvailableSequence`).
 * What it holds is masked before it is persisted (#1150) and carries no actor; the rows of an ended tree
 * are kept for `retention.executionStream` and removed by the recovery sweep. Every write and every read
 * looks at the tree's `erased_at` inside its own step (#1471): an erased tree's stream is never written
 * again and never read — `ExecutionError.Erased`. Listed only in `@Application({ providers })`; the
 * built-in default is in memory, `SqliteExecutionStreamRepository` keeps it in the application's SQLite file.
 */
export abstract class ExecutionStreamRepository {
  /** Resolves when the store is reachable (one fast round trip), rejects with why not (#300). */
  abstract ping(): Promise<void>;

  /**
   * One atomic step: refuses an erased tree (`ExecutionError.Erased`, nothing written); gives `events` the
   * next sequences (`last + 1 …`), in the order given; trims the rows with `sequence <= last - maxEventsPerTree`
   * (`firstAvailableSequence` moves up); sets the tree's `isTerminal` and, when given, `expiresAt`. Two
   * writers of one tree never get the same sequence. Returns the new last sequence (`0` for an empty
   * batch of an unwritten tree). A `maxEventsPerTree` that is not a whole number of 1 or more rejects.
   */
  abstract appendBatch(
    tree: ExecutionStreamTreeKey,
    events: readonly Omit<SequencedExecutionEvent, "sequence">[],
    options: ExecutionStreamAppendOptions,
  ): Promise<number>;

  /**
   * Refuses an erased tree (`ExecutionError.Erased`); `undefined` when the tree has no stream yet; else up to
   * `limit` events (a whole number of 1 or more) with `sequence > afterSequence` (0 or more), oldest first,
   * with the tree's first and last sequence and whether it ended — read in one step, so they agree.
   */
  abstract readAfter(
    tree: ExecutionTree,
    afterSequence: number,
    limit: number,
  ): Promise<ExecutionStreamSlice | undefined>;

  /**
   * Removes the streams whose `expiresAt` is before `cutoff` and whose tree `isEnded` says ended (a tree that
   * has not ended is never removed, whatever its expiry); gives how many streams went. First, in batches, the streams of
   * the trees whose fence row has `erased_at`, whatever the cutoff and `isEnded` say: an erasure run by an instance of an
   * older release leaves them. They count, and a warning says how many, with no data of whose they were.
   */
  abstract deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number>;

  /**
   * Optional (a push wake-up; polling on the `Clock` is the floor): calls `onChanged` whenever the tree's last
   * sequence moves or its rows are erased. It carries no payload — the reader reads the store.
   */
  watchTree?(tree: ExecutionTree, onChanged: () => void): Promise<ExecutionStreamWatch>;
}

/** The ring buffer's cap, checked: a whole number of 1 or more. */
export function checkedMaxEvents(max: number): number {
  if (!Number.isSafeInteger(max) || max < 1)
    throw new RangeError("maxEventsPerTree is a whole number of 1 or more");
  return max;
}

/** A cursor or a page size, checked: a whole number of `least` or more. */
export function checkedCount(name: string, value: number, least: number): number {
  if (!Number.isSafeInteger(value) || value < least)
    throw new RangeError(`${name} is a whole number of ${String(least)} or more`);
  return value;
}

/** One tree's stream in memory: its head and its events, oldest first. */
export interface InMemoryStream {
  readonly key: ExecutionStreamTreeKey;
  firstSequence: number;
  lastSequence: number;
  isTerminal: boolean;
  expiresAt: number | undefined;
  events: SequencedExecutionEvent[];
}

/** A tree's stream with `events` after its own: sequenced from where it was, trimmed to the cap, its end and expiry as the batch says. */
function grownStream(
  found: Omit<InMemoryStream, "isTerminal"> | undefined,
  tree: ExecutionStreamTreeKey,
  events: readonly Omit<SequencedExecutionEvent, "sequence">[],
  options: ExecutionStreamAppendOptions,
  max: number,
): InMemoryStream {
  const previous = found ?? {
    key: tree,
    firstSequence: 1,
    lastSequence: 0,
    expiresAt: undefined,
    events: [],
  };
  let last = previous.lastSequence;
  const kept = [...previous.events];
  for (const event of events) {
    last += 1;
    kept.push(structuredClone({ ...event, sequence: last }));
  }
  const trimmed = Math.max(0, last - max);
  return {
    key: previous.key,
    firstSequence: Math.max(previous.firstSequence, trimmed + 1),
    lastSequence: last,
    isTerminal: options.isTerminal === true,
    expiresAt: options.expiresAt?.getTime() ?? previous.expiresAt,
    events: kept.slice(-max),
  };
}

/** The built-in default: the streams in this instance's memory (a test's instances share them), a copy of each event. */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryExecutionStreamRepository extends ExecutionStreamRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_STREAM_DATA_MAP;

  constructor(private readonly database: InMemoryDatabase) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  appendBatch(
    tree: ExecutionStreamTreeKey,
    events: readonly Omit<SequencedExecutionEvent, "sequence">[],
    options: ExecutionStreamAppendOptions,
  ): Promise<number> {
    return stepOf(() => {
      const max = checkedMaxEvents(options.maxEventsPerTree);
      refusedIfGoneInMemory(this.database, tree, "appendExecutionStream");
      const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
      const grown = grownStream(
        this.database.executionStreams.get(key),
        tree,
        events,
        options,
        max,
      );
      this.database.executionStreams.set(key, grown);
      for (const wake of this.database.executionStreamWatchers.get(key) ?? []) wake();
      return grown.lastSequence;
    });
  }

  readAfter(
    tree: ExecutionTree,
    afterSequence: number,
    limit: number,
  ): Promise<ExecutionStreamSlice | undefined> {
    return stepOf(() => {
      checkedCount("afterSequence", afterSequence, 0);
      checkedCount("limit", limit, 1);
      refusedIfErasedInMemory(this.database, tree, "readExecutionStream");
      const stream = this.database.executionStreams.get(
        treeKeyOf(tree.tenantId, tree.rootExecutionId),
      );
      if (stream === undefined) return undefined;
      return {
        events: stream.events
          .filter((event) => event.sequence > afterSequence)
          .slice(0, limit)
          .map((event) => structuredClone(event)),
        firstAvailableSequence: stream.firstSequence,
        lastSequence: stream.lastSequence,
        isTerminal: stream.isTerminal,
      };
    });
  }

  async deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number> {
    let removed = markedStreamsErased(this.database);
    for (const [key, stream] of [...this.database.executionStreams]) {
      if (stream.expiresAt === undefined || stream.expiresAt >= cutoff.getTime()) continue;
      // an ended tree stays ended: asked before the rows go, never a live tree's are removed
      if (!(await isEnded(stream.key))) continue;
      removed += Number(this.database.executionStreams.delete(key));
    }
    return removed;
  }

  override watchTree(tree: ExecutionTree, onChanged: () => void): Promise<ExecutionStreamWatch> {
    const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
    const watchers = this.database.executionStreamWatchers.get(key) ?? new Set<() => void>();
    watchers.add(onChanged);
    this.database.executionStreamWatchers.set(key, watchers);
    return Promise.resolve({
      close: () => {
        watchers.delete(onChanged);
        if (watchers.size === 0) this.database.executionStreamWatchers.delete(key);
        return Promise.resolve();
      },
    });
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedExecutionStreams);

  /** Whether the store holds data of an ended tree (#1689): the rows its erasure selects, by the same keys. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, streamRows);
}
