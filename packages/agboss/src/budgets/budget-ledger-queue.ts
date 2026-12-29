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
const writtenAs = (
  record: UsageRecord,
  { ledgerId, madeAt }: Pick<LedgerEntry, "ledgerId" | "madeAt">,
): UsageRecord => ({ ...record, ledger: { state: LedgerState.Written, ledgerId, madeAt } });

/** Spend to put in the ledger once, whoever made it: its entry, the counters it goes to, and what to do once it is counted. */
interface OwedEntry {
  readonly entry: LedgerEntry;
  readonly kept: UsageRecord;
  readonly counters: readonly CostCounter[];
  readonly onCounted: () => void;
}

/**
 * Serializes a `BudgetMeter`'s counter reads and ledger writes so they never overlap (#338, #727, #770, #1379).
 */
export class BudgetLedgerQueue {
  recorded: Spend = NO_SPEND;
  tallied: LedgerEntry[] = [];
  unwritten: LedgerEntry[] = [];
  readonly #owed = new Map<string, OwedEntry>();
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

  /** Counts the `records` made here as tallied: their entries, and all of `records` with those marked as in the ledger. */
  tally(records: readonly UsageRecord[]): {
    readonly own: readonly LedgerEntry[];
    readonly kept: readonly UsageRecord[];
  } {
    const own: LedgerEntry[] = [];
    const kept = records.map((record): UsageRecord => {
      if (!isRecordedHere(record)) return record;
      const entry = this.#countedEntryOf(record);
      own.push(entry);
      return { ...writtenAs(record, entry), caller: entry.caller };
    });
    this.tallied.push(...own);
    return { own, kept };
  }

  /** `entryOf` of spend this pass counts as it is made: its own id counts too (#1843), so the same spend booked again is known. */
  #countedEntryOf(record: UsageRecord): LedgerEntry {
    const entry = this.entryOf(record);
    this.ids.count([writtenAs(record, entry)]);
    return entry;
  }

  /**
   * Leaves spend that may be in the ledger already to the next `flush` (#1843), unless this pass counts it by now:
   * uncounted until then, for the counter read before may hold it. The record as in the ledger.
   */
  owe(record: UsageRecord, counters: readonly CostCounter[], onCounted: () => void): UsageRecord {
    const entry = this.entryOf(record);
    const kept = writtenAs(record, entry);
    if (this.ids.has(entry.ledgerId)) onCounted();
    else this.#owed.set(entry.ledgerId, { entry, kept, counters, onCounted });
    return kept;
  }

  /** Whether spend waits for a `flush`. */
  get isOwing(): boolean {
    return this.#owed.size > 0;
  }

  /**
   * Writes what is owed, each to its own counters, and counts it with the counters read after. One refused as older than the
   * ledger's retention was booked, or can be no more: final. Any other failure leaves all of it owed: the ledger adds an id once.
   */
  async #writeOwed(
    readCounters: () => Promise<ReadonlyMap<string, Spend>>,
    onApplied: (values: ReadonlyMap<string, Spend>, recorded: Spend) => void,
  ): Promise<void> {
    const owed = [...this.#owed.values()];
    if (owed.length === 0) return;
    for (const { counters, entry } of owed)
      await this.ledger.saveAll(counters, [entry]).catch((error: unknown) => {
        if (!(error instanceof StoreError.LedgerEntryExpired)) throw error;
      });
    const values = await readCounters();
    const records = owed.map(({ kept }) => kept);
    this.recorded = plus(this.recorded, spendOf(records));
    this.ids.count(records);
    for (const { entry, onCounted } of owed) {
      this.#owed.delete(entry.ledgerId);
      onCounted();
    }
    onApplied(values, this.recorded);
  }

  commit(records: readonly LedgerEntry[]): Spend {
    this.recorded = plus(this.recorded, spendOf(records));
    this.tallied = [...unrecordedOf(this.tallied, records)];
    return this.recorded;
  }

  /** Writes what a failed write left, and what is owed. */
  async flush(
    readCounters: () => Promise<ReadonlyMap<string, Spend>>,
    onApplied: (values: ReadonlyMap<string, Spend>, recorded: Spend) => void,
  ): Promise<void> {
    await this.#writeUnwritten(readCounters, onApplied);
    await this.#writeOwed(readCounters, onApplied);
  }

  async #writeUnwritten(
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
