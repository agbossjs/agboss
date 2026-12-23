import { LimitError } from "../core/error-families/limit-errors.js";
import { usd } from "../units/index.js";
import type { Clock } from "../infrastructure/clock.js";
import { unrecordedOf } from "../finops/record-stream.js";
import type { UsageRecord } from "../finops/usage.js";
import {
  countersOf,
  firstBreachOf,
  larger,
  leastLeft,
  minus,
  NO_SPEND,
  plus,
  spendOf,
  type Spend,
} from "./budget-spend.js";
import { LedgerState } from "../finops/ledger-mark.js";
import type {
  CostLedgerRepository,
  LedgerEntry,
} from "../infrastructure/cost-ledger.repository.js";
import { counterKeyOf } from "../infrastructure/cost-ledger.repository.js";
import { checkDeadline, type ExecutionDeadline } from "./execution-deadline.js";
import { counterOf, isRecordedHere, ledgerEntryOf, LedgerIds } from "./budget-check.js";
import type { BudgetCheck, CounterSnapshot, ExecutionBudgetRecord } from "./budget-check.js";

export * from "./budget-check.js";
export { settledSaverOf } from "../app/settled-spend-checkpointer.js";

/**
 * Budgets at run time (#261 PR 5): which budgets an execution has — its own workflow's execution
 * budget (else the default one), every tenant budget and every application budget —, their
 * `maxSpend()` read once, at its start, and kept for the whole execution (in its state, so a resume
 * or a recovery keeps them), the ledger checked before the first step (any exhausted → the
 * execution is rejected) and every model call's cost counted in all of them, the first exhausted
 * stopping the execution with `LimitError.Budget`. Nothing is reserved: parallel executions of one
 * tenant may overrun a little on a race, and a budget may be exceeded by at most the calls in flight
 * when it was exhausted (#338: the pass's live tally aborts them), plus (#664) the spend of the steps
 * it never holds back (the undos, automatic or a side path's; the actions of the side path that took
 * a limit, step by step) and, across instances (#727, #732), what the steps spend that passed their
 * check before that spend was in the ledger — one write after it was made, a step that read the
 * counters before then being one in flight.
 */

/**
 * The budgets of one pass of an execution (its run, a resume, a recovery): their counters read
 * before each step (`refresh`, so the spend of the tenant's other executions counts),
 * checked before each step and model call (`check`), each call's cost added to every one of them
 * (`record`). A counter's value now = what it held at the last read + what the execution spent
 * since that the read does not hold.
 *
 * The live tally (#338): the pass's spend is also counted as it is made (`tally` — an agent's
 * model calls, guardrails and judges, a tool's or a step's service spend, an arbiter's decision, a
 * model router's decision with its PII and guardrail calls, #1090), before it reaches the state —
 * so every record in a checkpoint's writes is in the ledger already. A check takes the larger of the caller's view (its state's spend) and the meter's (what it
 * recorded plus the tally not in the ledger yet), so a branch of a parallel launch sees its
 * siblings' spend while they run. A tally that exhausts a budget aborts `exhausted`
 * with that `LimitError.Budget`: every branch of the pass's launches watches it, so their
 * in-flight calls stop at once. One meter per pass and tree on this instance (the lease gives one
 * mover); other instances see the spend through the ledger only.
 *
 * Written as it is made (#727, #732): a tally is written to the ledger at once — so the tree's
 * steps on other instances (its children on any instance, their siblings, the parent of one) see it
 * at their next read of the counters — and the state keeps the record marked as in the ledger
 * (`ledger: { state: LedgerState.Written, ledgerId, madeAt }`, #817). The pass writes a checkpoint only once every tally
 * before it is written (`settled`, `SettledSpendCheckpointSaver`), and queues a child on any
 * instance only then, so a durable state never holds a mark its ledger lacks. A record with a
 * `ledgerId` counts once by that id: this pass's own, or taken in once — a child's from another
 * instance, a takeover's restored writes —, never written again; a check does not count one that an
 * earlier pass wrote twice (it is in every read of this pass). The id is the pass's own
 * (`LedgerIds`): spend a step makes again after a crash or a takeover was billed again and counts
 * again; the ledger adds an entry once (`CostLedgerRepository.saveAll`), so a write retried after its
 * answer was lost counts once. Each entry is dated by its `madeAt` (#771): the ledger prunes
 * entries made longer ago than `@Application({ retention: { costLedgerEntries } })` and refuses a write of one
 * it may have pruned (`StoreError.LedgerEntryExpired`, the pass's reads fail with it), so a retry that
 * late is never counted twice — and one within it counts once.
 */
export class BudgetMeter implements BudgetCheck {
  /** What this pass wrote to the ledger, and what it took in as written there elsewhere. */
  #recorded: Spend = NO_SPEND;
  #snapshot: CounterSnapshot = { values: new Map(), recorded: NO_SPEND };
  /** The pass's spend tallied as it was made and not in the ledger yet (its write pending). */
  #tallied: LedgerEntry[] = [];
  /** The `ledgerId`s this pass gave, took in, or found counted before it (#727). */
  readonly #ids: LedgerIds;
  /** Tallied spend whose write failed: written again before the next write or checkpoint. */
  #unwritten: LedgerEntry[] = [];
  /** The meter's reads and writes, one at a time. */
  #turns: Promise<unknown> = Promise.resolve();
  readonly #exhausted = new AbortController();

  /**
   * `spentBefore` is what the execution spent before this pass — already in the ledger (0 for a new
   * execution); `counted` its records, when the pass has them: their `ledgerId`s are never taken in.
   */
  constructor(
    readonly records: readonly ExecutionBudgetRecord[],
    private readonly ledger: CostLedgerRepository,
    private readonly clock: Clock,
    spentBeforeUsd: number,
    /** The execution's deadline (#398 PR 2): checked with the budgets. */
    readonly deadline?: ExecutionDeadline,
    // Stryker disable next-line ArrayDeclaration: a stray string has no ledgerId, so it counts no id
    counted: readonly UsageRecord[] = [],
  ) {
    this.#ids = new LedgerIds(counted);
    // the tokens it spent before are those of the records it counted (a bare amount has none)
    this.spentBefore = { usd: spentBeforeUsd, tokens: spendOf(counted).tokens };
  }

  /** What the execution spent before this pass: already in the ledger. */
  private readonly spentBefore: Spend;

  /** Aborted, with its `LimitError.Budget` as the reason, when a tally exhausts a budget. */
  get exhausted(): AbortSignal {
    return this.#exhausted.signal;
  }

  /** Runs `work` after the meter's reads and writes before it: never beside one. */
  #inTurn(work: () => Promise<void>): Promise<void> {
    const turn = this.#turns.then(work);
    this.#turns = turn.catch(() => undefined);
    return turn;
  }

  /**
   * Every counter of the execution's budgets in its current period, as the ledger holds it now.
   * Tallied spend whose write failed is written again first (#770): a write whose answer was lost
   * may have landed, and a read that held it while the tally still counts it would count it twice
   * — so a read never runs beside such spend; when it fails again, so does the read.
   */
  async #read(): Promise<ReadonlyMap<string, Spend>> {
    await this.#writeUnwritten();
    return this.#readCounters();
  }

  /** The counters of `#read`, without the write of unwritten spend before it. */
  #readCounters(): Promise<ReadonlyMap<string, Spend>> {
    return countersOf(this.ledger, this.records, this.clock.now());
  }

  /** Reads every counter of the execution's budgets in their current period. */
  refresh(): Promise<void> {
    return this.#inTurn(async () => {
      const values = await this.#read();
      this.#snapshot = { values, recorded: this.#recorded };
    });
  }

  /** A budget's spend now, from the last read and the execution's total `executionSpent`. */
  #spentOf(record: ExecutionBudgetRecord, executionSpent: Spend, now: Date): Spend {
    const counted = this.#snapshot.values.get(counterKeyOf(counterOf(record, now))) ?? NO_SPEND;
    return plus(counted, minus(minus(executionSpent, this.spentBefore), this.#snapshot.recorded));
  }

  /** The execution's total as the meter knows it: before this pass, recorded, tallied. */
  #executionSpent(): Spend {
    return plus(plus(this.spentBefore, this.#recorded), spendOf(this.#tallied));
  }

  /**
   * The first budget exhausted at `executionSpent`, as its error; `counted` is the part of it the
   * counters do not hold through an earlier pass's writes (`executionSpent` when none).
   */
  #breachOf(
    executionSpent: Spend,
    path: readonly string[],
    usage: readonly UsageRecord[],
    counted = executionSpent,
  ): LimitError.Budget | undefined {
    const now = this.clock.now();
    const place = { path, executionSpent: executionSpent.usd, usage };
    return firstBreachOf(this.records, (record) => this.#spentOf(record, counted, now), place);
  }

  /**
   * Throws the first exhausted budget's error. `state` is what the execution's state holds — its
   * records, or their total (a state without spend written by an earlier pass).
   */
  check(
    state: number | readonly UsageRecord[],
    path: readonly string[],
    usage: readonly UsageRecord[] = [],
    unreported: readonly UsageRecord[] = [],
  ): void {
    const stateSpent = typeof state === "number" ? { usd: state, tokens: 0 } : spendOf(state);
    const written = typeof state === "number" ? NO_SPEND : this.#ids.writtenBefore(state);
    const meterSpent = this.#executionSpent();
    // spend the caller made and has not reported (a redaction's first call): in this check only, never kept
    const extra = spendOf(unreported);
    const spent = plus(larger(stateSpent, meterSpent), extra);
    checkDeadline(this.deadline, this.clock.now(), { path, spentUsd: usd(spent.usd), usage });
    const counted = plus(larger(minus(stateSpent, written), meterSpent), extra);
    const breach = this.#breachOf(spent, path, usage, counted);
    if (breach !== undefined) throw breach;
  }

  /** Adds `entries` to every counter (their period). */
  #save(entries: readonly LedgerEntry[]): Promise<void> {
    const now = this.clock.now();
    const counters = this.records.map((record) => counterOf(record, now));
    return this.ledger.saveAll(counters, entries);
  }

  /** `record` as an entry of the ledger under a new id of this pass, made now (#727, #771, #817). */
  #entryOf(record: UsageRecord): LedgerEntry {
    return ledgerEntryOf(record, this.#ids.mint(), this.clock.now());
  }

  /**
   * Writes tallied spend: in the ledger, out of the tally, with a read after it — an entry an
   * earlier run of its step wrote is not added again (#727), so only a read says what it holds.
   */
  async #write(records: readonly LedgerEntry[]): Promise<void> {
    await this.#save(records);
    this.#commit(records, await this.#read());
  }

  /** `records` written and counted, with `values` read after the write. */
  #commit(records: readonly LedgerEntry[], values: ReadonlyMap<string, Spend>): void {
    this.#recorded = plus(this.#recorded, spendOf(records));
    this.#tallied = [...unrecordedOf(this.#tallied, records)];
    this.#snapshot = { values, recorded: this.#recorded };
  }

  /**
   * Writes the tallied spend whose write failed; throws when it fails again. It reads the counters
   * without `#read`'s first write of unwritten spend: this is that write, and a read that called it
   * again would loop for ever, in microtasks no timer or test timeout ends (#1379).
   */
  async #writeUnwritten(): Promise<void> {
    const records = this.#unwritten;
    if (records.length === 0) return;
    this.#unwritten = [];
    try {
      await this.#save(records);
      this.#commit(records, await this.#readCounters());
    } catch (error) {
      this.#unwritten.push(...records);
      throw error;
    }
  }

  tally(records: readonly UsageRecord[], path: readonly string[] = []): readonly UsageRecord[] {
    // spend recorded elsewhere is in the ledger already: counted when it is taken in (#685)
    if (this.records.length === 0 || !records.some(isRecordedHere)) return records;
    // written at once (#727, #732): another instance's check sees it at its next read of the
    // counters; marked with its id, so no pass writes or counts it again
    const own: LedgerEntry[] = [];
    const kept = records.map((record): UsageRecord => {
      if (!isRecordedHere(record)) return record;
      // its entry's date (#771): a write of it retried after the ledger pruned it is refused
      const entry = this.#entryOf(record);
      own.push(entry);
      const { ledgerId, madeAt } = entry;
      return { ...record, ledger: { state: LedgerState.Written, ledgerId, madeAt } };
    });
    this.#tallied.push(...own);
    // a failed write is kept, still counted in the tally: the next write or checkpoint writes it
    void this.#inTurn(() =>
      this.#write(own).catch(() => {
        this.#unwritten.push(...own);
      }),
    );
    // the records are in the tally (and soon in the state): the error carries none of them
    const breach = this.#breachOf(this.#executionSpent(), path, []);
    if (breach !== undefined) this.#exhausted.abort(breach);
    return kept;
  }

  /**
   * Resolves once every spend tallied so far is in the ledger (#727, #732): awaited before a
   * checkpoint write, so a state that holds a record marked as in the ledger is never durable
   * before its write, and before a child is queued for any instance. Rejects when a write failed
   * twice.
   */
  settled(): Promise<void> {
    return this.#inTurn(() => this.#writeUnwritten());
  }

  /** The least any budget has left of `cap` when the execution has spent `spent` (`Infinity` without that cap). */
  #left(cap: "maxSpend" | "maxTokens", spent: Spend): number {
    const now = this.clock.now();
    return leastLeft(this.records, cap, (record) => this.#spentOf(record, spent, now));
  }

  /** The budget `extra` more spend would exhaust now, as its error (#1519); none when all have room. */
  breachIf(extra: Spend): LimitError.Budget | undefined {
    return this.#breachOf(plus(this.#executionSpent(), extra), [], []);
  }

  /** What the execution may still spend now: the least any of its budgets has left. */
  remaining(): number {
    return this.#left("maxSpend", this.#executionSpent());
  }

  /** The tokens the execution may still use now: the least any of its token budgets has left (`Infinity` without one). */
  remainingTokens(): number {
    return this.#left("maxTokens", this.#executionSpent());
  }

  /**
   * What the execution may spend in total at the last read: the least that any of its budgets has
   * left, plus what it spent before this pass (`Infinity` without budgets).
   */
  budgetUsd(): number {
    return this.#left("maxSpend", this.spentBefore) + this.spentBefore.usd;
  }

  /**
   * Counts spend already in the ledger, with a read that holds it: in one turn, nothing between.
   * Its `ledgerId`s count as this pass's from then on — with `recorded`, never before it.
   */
  async #takeIn(records: readonly UsageRecord[]): Promise<void> {
    if (records.length === 0) return;
    const values = await this.#read();
    this.#recorded = plus(this.#recorded, spendOf(records));
    this.#snapshot = { values, recorded: this.#recorded };
    this.#ids.count(records);
  }

  /**
   * Takes in a child's spend that its instance wrote to the ledger as it was made (#333 PR 3,
   * #685), before the parent's state shows it: counted, never written again — once, when its records
   * reach `record` later.
   */
  takeRecordedElsewhere(records: readonly UsageRecord[]): Promise<void> {
    // without budgets nothing is taken in: a deadline's error carries the caller's spend only
    if (this.records.length === 0) return Promise.resolve();
    return this.#inTurn(async () => {
      await this.#takeIn(this.#ids.uncounted(records, true));
    });
  }

  /**
   * Adds the calls' cost to every counter (their period); one in the ledger already (recorded
   * elsewhere, or written by a tally) only counts, once (#333, #685, #727). Resolves once every
   * spend tallied before it is in the ledger too.
   */
  record(records: readonly UsageRecord[]): Promise<void> {
    if (this.records.length === 0) return Promise.resolve();
    return this.#inTurn(async () => {
      await this.#writeUnwritten();
      // written at its step's end: each an entry of its own under a new id of the pass (#817 — the
      // ledger saves nothing without an identity; a step run again mints new ones, as a tally does)
      const own = records.filter(isRecordedHere).map((record) => this.#entryOf(record));
      const elsewhere = this.#ids.uncounted(records, false);
      this.#recorded = plus(this.#recorded, spendOf(own));
      if (own.length > 0) await this.#save(own);
      await this.#takeIn(elsewhere);
    });
  }
}

/** A record written at its step's end under its own identity (#810), when it has one. */

/** A pass's budgets over the records the execution keeps. */
export const meterOf = (
  application: { readonly ledger: CostLedgerRepository; readonly clock: Clock },
  records: readonly ExecutionBudgetRecord[],
  spentBefore: number,
  deadline?: ExecutionDeadline,
  // Stryker disable next-line ArrayDeclaration: a stray string has no ledgerId, so it counts no id
  counted: readonly UsageRecord[] = [],
): BudgetMeter =>
  new BudgetMeter(records, application.ledger, application.clock, spentBefore, deadline, counted);
