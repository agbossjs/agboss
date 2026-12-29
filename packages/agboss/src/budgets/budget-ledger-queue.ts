import { LedgerState } from "../finops/ledger-mark.js";
import { unrecordedOf } from "../finops/record-stream.js";
import type { UsageRecord } from "../finops/usage.js";
import type { Clock } from "../infrastructure/clock.js";
import { StoreError } from "../core/error-families/store-errors.js";
import type {
  CostCounter,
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

/** `record` marked as in the ledger under the id of `entry`. */
export const writtenAs = (
  record: UsageRecord,
  { ledgerId, madeAt }: Pick<LedgerEntry, "ledgerId" | "madeAt">,
): UsageRecord => ({ ...record, ledger: { state: LedgerState.Written, ledgerId, madeAt } });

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

  /** `entryOf` of spend this pass counts as it is made: its own id counts too (#1843), so the same spend booked again is known. */
  countedEntryOf(record: UsageRecord): LedgerEntry {
    const entry = this.entryOf(record);
    this.ids.count([writtenAs(record, entry)]);
    return entry;
  }

  /**
   * Saves `entry`, that of `kept`, to `counters`; whether nothing is left to write: one refused as older than the ledger's retention never can
   * be. Any other failure leaves it, counted, to the next write.
   */
  async isBooked(
    counters: readonly CostCounter[],
    entry: LedgerEntry,
    kept: UsageRecord,
  ): Promise<boolean> {
    try {
      await this.ledger.saveAll(counters, [entry]);
      return true;
    } catch (error) {
      if (error instanceof StoreError.LedgerEntryExpired) return true;
      this.ids.count([kept]);
      this.tallied.push(entry);
      this.unwritten.push(entry);
      return false;
    }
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
