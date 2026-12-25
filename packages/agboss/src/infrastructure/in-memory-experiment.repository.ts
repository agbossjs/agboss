import { Injectable } from "../components/decorators.js";
import type { DataMap } from "./data-map.js";
import { EXPERIMENT_DATA_MAP } from "./experiment-data-map.js";
import { ExperimentRepository } from "./experiment.repository.js";
import { erasing } from "./in-memory-erase.js";
import { isSourceErasedInMemory } from "./in-memory-erasure-source.js";
import { erasedExperimentPins } from "./in-memory-experiment-erase.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "./in-memory-database.js";
import { experimentPinRows, inMemoryProbing } from "./in-memory-tree-probe.js";
import { matchesQuery, pinKeyOf, recordsOrder } from "./experiment-query.js";
import { checkedCount } from "./execution-stream.repository.js";
import { stepOf } from "./in-memory-step.js";
import type {
  ExperimentQuery,
  ExperimentRecord,
  ExperimentReplaceOutcome,
  PinSource,
  StickyPin,
  StickyPinKey,
  StickyPinOutcome,
} from "../experiments/record.js";

/** The built-in default: the experiments in this instance's memory (a test's instances share them), a copy of each. */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryExperimentRepository extends ExperimentRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXPERIMENT_DATA_MAP;

  constructor(private readonly database: InMemoryDatabase) {
    super();
  }

  /** Whether a pin of the tree's thread is kept (#1689): its fence row is what an erasure finds it by. */
  readonly holdsDataOf = inMemoryProbing(() => this.database, experimentPinRows);

  ping(): Promise<void> {
    return Promise.resolve();
  }

  create(record: ExperimentRecord): Promise<boolean> {
    return stepOf(() => {
      if (this.database.experiments.has(record.experimentId)) return false;
      this.database.experiments.set(record.experimentId, structuredClone(record));
      return true;
    });
  }

  find(experimentId: string): Promise<ExperimentRecord | undefined> {
    return stepOf(() => cloned(this.database.experiments.get(experimentId)));
  }

  list(query: ExperimentQuery): Promise<readonly ExperimentRecord[]> {
    return stepOf(() => {
      const limit = checkedCount("limit", query.limit, 1);
      return [...this.database.experiments.values()]
        .filter((record) => matchesQuery(record, query))
        .sort(recordsOrder)
        .slice(0, limit)
        .map((record) => structuredClone(record));
    });
  }

  replace(next: ExperimentRecord, expectedVersion: number): Promise<ExperimentReplaceOutcome> {
    return stepOf(() => {
      const current = this.database.experiments.get(next.experimentId);
      if (current?.version !== expectedVersion)
        return { replaced: false, current: cloned(current) };
      const record = { ...structuredClone(next), version: expectedVersion + 1 };
      this.database.experiments.set(next.experimentId, record);
      return { replaced: true, record: structuredClone(record) };
    });
  }

  pin(pin: StickyPin, source: PinSource): Promise<StickyPinOutcome> {
    return stepOf((): StickyPinOutcome => {
      if (isSourceErasedInMemory(this.database, { ...source, tenantId: pin.tenantId }))
        return { kind: "erased" };
      const key = pinKeyOf(pin);
      const kept = this.database.experimentPins.get(key) ?? structuredClone(pin);
      this.database.experimentPins.set(key, kept);
      return { kind: "pinned", pin: structuredClone(kept) };
    });
  }

  findPin(key: StickyPinKey): Promise<StickyPin | undefined> {
    return stepOf(() => cloned(this.database.experimentPins.get(pinKeyOf(key))));
  }

  deleteExpiredBefore(cutoff: Date): Promise<number> {
    return stepOf(() => {
      const gone = [...this.database.experiments.values()].filter(
        (record) => record.expiresAt !== undefined && record.expiresAt < cutoff,
      );
      for (const record of gone) this.database.experiments.delete(record.experimentId);
      const ids = new Set(gone.map((record) => record.experimentId));
      for (const [key, pin] of [...this.database.experimentPins])
        if (ids.has(pin.experimentId)) this.database.experimentPins.delete(key);
      return gone.length;
    });
  }

  /** Executes the data map's erasure for the scope (#1471, ADR-0037). */
  readonly eraseData = erasing(() => this.database, erasedExperimentPins);
}

const cloned = <T>(value: T | undefined): T | undefined =>
  value === undefined ? undefined : structuredClone(value);
