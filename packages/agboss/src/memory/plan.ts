import type { Class } from "../components/injection.js";
import type { AgentsConfigOf } from "../config/types.js";
import { TurnLimit } from "../config/types.js";
import { Ttl } from "../units/index.js";
import type { AssembledMemories } from "./assembly.js";
import {
  CUSTOM_COMPACTION,
  CompactionStrategy,
  type SummaryMaxTokens,
  type UncompactedTurns,
} from "./memory.decorator.js";

/**
 * A workflow's memory at run time (#120 PR 3): each reader's window and compaction, and every
 * compaction that writes summaries with the smallest window among its readers — built from the
 * config (a profile may change windows and settings) over the assembled readers.
 */

/** What every compaction that writes summaries has as it runs. */
interface CompactionInUseBase {
  readonly name: string;
  /** The smallest window among its readers: it summarises every turn older than this. */
  readonly window: UncompactedTurns;
  readonly turnsBetweenCompactions: number;
  /**
   * How many of its stored summaries a reader sees: the queue's length, 1 for a single summary and
   * for a custom one (its one record holds the whole list `compact()` gave).
   */
  readonly summaryQueueLength: number;
}

/** A compaction whose model writes the summaries. */
export interface ModelCompactionInUse extends CompactionInUseBase {
  readonly strategy: CompactionStrategy.SummaryQueue | CompactionStrategy.SingleSummary;
  readonly prompt: string;
  /** The limit the summary is cut at: its own, else `defaults.models.maxTokens` (#1462); unset only where assembly refuses (`[limits.max-tokens-required]`). */
  readonly summaryMaxTokens: SummaryMaxTokens | undefined;
}

/** A custom compaction (#382): its class's `compact()` writes them. */
export interface CustomCompactionInUse extends CompactionInUseBase {
  readonly strategy: typeof CUSTOM_COMPACTION;
  /** The `@Memory` class, created by the container. */
  readonly type: Class;
}

/** A compaction that writes summaries, as it runs. */
export type CompactionInUse = ModelCompactionInUse | CustomCompactionInUse;

/** One reader of the thread: its window and, when it has one that writes summaries, its compaction. */
export interface MemoryReader {
  readonly window: UncompactedTurns;
  readonly compaction?: CompactionInUse;
}

/** The workflow's memory: by reader, and the compactions that write summaries. */
export interface MemoryPlan {
  /** By agent / model router name; a name not here reads the workflow's window, no summaries. */
  readonly readers: ReadonlyMap<string, MemoryReader>;
  readonly compactions: readonly CompactionInUse[];
  /** What a reader not listed reads. */
  readonly fallback: MemoryReader;
}

/** A window as a count to compare: `TurnLimit.All` is above every number. */
const sizeOf = (window: UncompactedTurns): number =>
  window === TurnLimit.All ? Number.POSITIVE_INFINITY : window;

/**
 * The window of a compaction: the smallest among its readers' (`TurnLimit.All` when every reader
 * sees every turn — then nothing is ever summarised).
 */
export function windowOfCompaction(windows: readonly UncompactedTurns[]): UncompactedTurns {
  const smallest = Math.min(...windows.map(sizeOf));
  return Number.isFinite(smallest) ? smallest : TurnLimit.All;
}

type Settings = NonNullable<AgentsConfigOf<string>["memories"]>[string];

const isQueue = (settings: Settings): boolean =>
  settings.strategy === CompactionStrategy.SummaryQueue;

/** Each reader's window: an agent's own in the config (a profile may set it), else its own, else the workflow's. */
function windowsOf(
  config: AgentsConfigOf<string>,
  assembled: AssembledMemories | undefined,
): ReadonlyMap<string, UncompactedTurns> {
  const agents = new Map(Object.entries(config.agents));
  const names = [...new Set([...agents.keys(), ...(assembled?.readers.keys() ?? [])])];
  return new Map(
    names.map((name) => [
      name,
      agents.get(name)?.uncompactedTurns ??
        assembled?.readers.get(name)?.uncompactedTurns ??
        config.defaults.uncompactedTurns,
    ]),
  );
}

/** A custom compaction in use (#382): its class, its count; one stored record holds its list. */
const customInUse = (
  loaded: AssembledMemories["memories"][number],
  settings: Settings | undefined,
  windows: readonly UncompactedTurns[],
): CustomCompactionInUse => ({
  name: loaded.name,
  strategy: CUSTOM_COMPACTION,
  type: loaded.type,
  window: windowOfCompaction(windows),
  turnsBetweenCompactions: settings?.turnsBetweenCompactions ?? 1,
  summaryQueueLength: 1,
});

/** A compaction in use as it runs, from its settings (a profile may change them); none for `None`. */
function compactionInUse(
  loaded: AssembledMemories["memories"][number],
  settings: Settings | undefined,
  windows: readonly UncompactedTurns[],
  defaultMaxTokens: number | undefined,
): CompactionInUse[] {
  if (settings?.model === undefined || settings.strategy === CUSTOM_COMPACTION) return [];
  const queue = isQueue(settings);
  return [
    {
      name: loaded.name,
      strategy: queue ? CompactionStrategy.SummaryQueue : CompactionStrategy.SingleSummary,
      prompt: loaded.prompt,
      window: windowOfCompaction(windows),
      turnsBetweenCompactions: settings.turnsBetweenCompactions ?? 1,
      summaryQueueLength: queue ? (settings.summaryQueueLength ?? 1) : 1,
      summaryMaxTokens: settings.model.maxTokens ?? defaultMaxTokens,
    },
  ];
}

/** The workflow's memory plan. */
export function memoryPlanOf(
  config: AgentsConfigOf<string>,
  assembled: AssembledMemories | undefined,
): MemoryPlan {
  const windows = windowsOf(config, assembled);
  const usersOf = (compaction: string): UncompactedTurns[] =>
    [...windows].flatMap(([name, window]) =>
      assembled?.readers.get(name)?.memory === compaction ? [window] : [],
    );
  const compactions = (assembled?.memories ?? []).flatMap((loaded) =>
    loaded.mode === CUSTOM_COMPACTION
      ? [customInUse(loaded, config.memories?.[loaded.name], usersOf(loaded.name))]
      : compactionInUse(
          loaded,
          config.memories?.[loaded.name],
          usersOf(loaded.name),
          config.defaults.models.maxTokens,
        ),
  );
  const byName = new Map(compactions.map((compaction) => [compaction.name, compaction]));
  const readers = new Map(
    [...windows].map(([name, window]): [string, MemoryReader] => {
      const named = assembled?.readers.get(name)?.memory;
      const compaction = named === undefined ? undefined : byName.get(named);
      return [name, compaction === undefined ? { window } : { window, compaction }];
    }),
  );
  return { readers, compactions, fallback: { window: config.defaults.uncompactedTurns } };
}

/** A reader's plan: its own, else the workflow's window without summaries. */
export const readerOf = (plan: MemoryPlan, name: string): MemoryReader =>
  plan.readers.get(name) ?? plan.fallback;

/**
 * How many finished `Turn` rows an active thread of the workflow keeps (#1661): the largest `maxKeptTurns` of
 * its memories — each left out defaulting to twice the widest window a reader sees — and never fewer than that
 * window. `undefined` keeps every turn: a workflow with no memory (its `runTtl` bounds it), a memory that sets
 * `maxKeptTurns: Ttl.Forever`, or a reader that sees every turn (`TurnLimit.All`).
 */
export function keptTurnsOf(
  plan: MemoryPlan,
  assembled: AssembledMemories | undefined,
): number | undefined {
  const memories = assembled?.memories ?? [];
  if (memories.length === 0) return undefined;
  const widest = Math.max(
    sizeOf(plan.fallback.window),
    ...[...plan.readers.values()].map((reader) => sizeOf(reader.window)),
  );
  if (!Number.isFinite(widest)) return undefined;
  let kept = 0;
  for (const memory of memories) {
    if (memory.maxKeptTurns === Ttl.Forever) return undefined;
    kept = Math.max(kept, memory.maxKeptTurns ?? widest * 2);
  }
  return Math.max(kept, widest, 1);
}
