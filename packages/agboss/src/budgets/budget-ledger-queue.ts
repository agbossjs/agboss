import { unrecordedOf } from "../finops/record-stream.js";
import type { UsageRecord } from "../finops/usage.js";
import type { Clock } from "../infrastructure/clock.js";
import type {
  CostLedgerRepository,
  LedgerEntry,
} from "../infrastructure/cost-ledger.repository.js";
import {
  counterOf,
  isRecordedHere,
  ledgerEntryOf,
  type ExecutionBudgetRecord,
  type LedgerIds,
} from "./budget-check.js";
import { NO_SPEND, plus, spendOf, type Spend } from "./budget-spend.js";

/**
 * Serializes a `BudgetMeter`'s counter reads and ledger writes so they never overlap (#338, #727, #770, #1379).
 */
export class BudgetLedgerQueue {
  recorded: Spend = NO_SPEND;
  tallied: LedgerEntry[] = [];
  unwritten: LedgerEntry[] = [];
  #turns: Promise<unknown> = Promise.resolve();

  constructor(
    readonly records: readonly ExecutionBudgetRecord[],
    private readonly ledger: CostLedgerRepository,
    private readonly clock: Clock,
    readonly ids: LedgerIds,
  ) {}

  inTurn(work: () => Promise<void>): Promise<void> {
    const turn = this.#turns.then(work);
    this.#turns = turn.catch(() => undefined);
    return turn;
  }

  save(entries: readonly LedgerEntry[]): Promise<void> {
    const now = this.clock.now();
    const counters = this.records.map((record) => counterOf(record, now));
    return this.ledger.saveAll(counters, entries);
  }

  entryOf(record: UsageRecord): LedgerEntry {
    return ledgerEntryOf(record, this.ids.mint(), this.clock.now());
  }

  commit(records: readonly LedgerEntry[]): Spend {
    this.recorded = plus(this.recorded, spendOf(records));
    this.tallied = [...unrecordedOf(this.tallied, records)];
    return this.recorded;
  }

  async writeUnwritten(
    readCounters: () => Promise<ReadonlyMap<string, Spend>>,
    onApplied: (values: ReadonlyMap<string, Spend>, recorded: Spend) => void,
  ): Promise<void> {
    const records = this.unwritten;
    if (records.length === 0) return;
    this.unwritten = [];
    try {
      await this.save(records);
      const values = await readCounters();
      onApplied(values, this.commit(records));
    } catch (error) {
      this.unwritten.push(...records);
      throw error;
    }
  }

  async takeIn(
    records: readonly UsageRecord[],
    read: () => Promise<ReadonlyMap<string, Spend>>,
    onApplied: (values: ReadonlyMap<string, Spend>, recorded: Spend) => void,
  ): Promise<void> {
    if (records.length === 0) return;
    const values = await read();
    this.recorded = plus(this.recorded, spendOf(records));
    onApplied(values, this.recorded);
    this.ids.count(records);
  }

  hasPendingHere(records: readonly UsageRecord[]): boolean {
    return this.records.length > 0 && records.some(isRecordedHere);
  }
}
