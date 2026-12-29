import { LimitError } from "../core/error-families/limit-errors.js";
import { usd } from "../units/index.js";
import type { Clock } from "../infrastructure/clock.js";
import { BudgetLedgerQueue } from "./budget-ledger-queue.js";
import { joinedSpend, PassSpend } from "../finops/pass-spend.js";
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
import type {
  CostCounter,
  CostLedgerRepository,
  LedgerEntry,
} from "../infrastructure/cost-ledger.repository.js";
import { counterKeyOf } from "../infrastructure/cost-ledger.repository.js";
import type { OutboundReservationStore } from "./budget-reservations.js";
import { ReservationHold } from "./reservation-hold.js";
import { checkDeadline, type ExecutionDeadline } from "./execution-deadline.js";
import { counterOf, isRecordedHere, LedgerIds } from "./budget-check.js";
import type { BudgetCheck, CounterSnapshot, ExecutionBudgetRecord } from "./budget-check.js";

export * from "./budget-check.js";

type Records = readonly UsageRecord[];

export { settledSaverOf } from "../app/settled-spend-checkpointer.js";
export { meterOf } from "./budget-meter-factory.js";

/**
 * Budgets at run time (#261 PR 5): which budgets an execution has — its own workflow's execution
 * budget (else the default one), every tenant budget and every application budget —, their
 * `maxSpend()` read once, at its start, and kept for the whole execution (in its state, so a resume
 * or a recovery keeps them), the ledger checked before the first step (any exhausted → the
 * execution is rejected) and every model call's cost counted in all of them, the first exhausted
 * stopping the execution with `LimitError.Budget`. Model calls are not reserved: runs of one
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
  #snapshot: CounterSnapshot = { values: new Map(), recorded: NO_SPEND };
  readonly #exhausted = new AbortController();
  readonly #reservations = new ReservationHold();
  readonly #io: BudgetLedgerQueue;
  /** All the pass spent, budgets or none (#1872). */
  readonly made = new PassSpend();

  constructor(
    readonly records: readonly ExecutionBudgetRecord[],
    private readonly ledger: CostLedgerRepository,
    private readonly clock: Clock,
    spentBeforeUsd: number,
    readonly deadline?: ExecutionDeadline,
    // Stryker disable next-line ArrayDeclaration: a stray string has no ledgerId, so it counts no id
    counted: readonly UsageRecord[] = [],
    private readonly outboundCalls?: OutboundReservationStore,
    private readonly knownTenantId?: string,
  ) {
    this.#io = new BudgetLedgerQueue(records, ledger, clock, new LedgerIds(counted));
    this.spentBefore = { usd: spentBeforeUsd, tokens: spendOf(counted).tokens };
  }

  private readonly spentBefore: Spend;

  get exhausted(): AbortSignal {
    return this.#exhausted.signal;
  }

  async #flushUnwritten(): Promise<void> {
    await this.#io.flush(() => this.#readCounters(), this.#keepRead);
  }

  readonly #keepRead = (values: ReadonlyMap<string, Spend>, recorded: Spend): void => {
    this.#snapshot = { values, recorded };
  };

  async #read(): Promise<ReadonlyMap<string, Spend>> {
    await this.#flushUnwritten();
    return this.#readCounters();
  }

  async #readCounters(): Promise<ReadonlyMap<string, Spend>> {
    const now = this.clock.now();
    // Load pending reservations BEFORE reading ledger spend so a call booking between the two
    // reads can never produce a transient undercount ($0 spent + $0 reserved).
    await this.#reservations.load(this.outboundCalls, this.records, this.knownTenantId, now);
    return countersOf(this.ledger, this.records, now);
  }
  countersNow(now = this.clock.now()): readonly CostCounter[] {
    return this.records.map((record) => counterOf(record, now));
  }
  reserve(idempotencyKey: string, costUsd: number, counters: readonly CostCounter[]): () => void {
    return this.#reservations.reserve(idempotencyKey, costUsd, counters, (x) => this.breachIf(x));
  }
  /** `reserve` of a call no budget refuses (#1609): an undo's, a limit's own reaction's. */
  hold(idempotencyKey: string, costUsd: number, counters: readonly CostCounter[]): () => void {
    return this.#reservations.reserve(idempotencyKey, costUsd, counters, () => undefined);
  }
  releaseReservation(idempotencyKey: string): void {
    this.#reservations.release(idempotencyKey);
  }

  refresh(): Promise<void> {
    return this.#io.inTurn(async () => {
      this.#snapshot = { values: await this.#read(), recorded: this.#io.recorded };
    });
  }

  #madeOf(record: ExecutionBudgetRecord, executionSpent: Spend, now: Date): Spend {
    const counted = this.#snapshot.values.get(counterKeyOf(counterOf(record, now))) ?? NO_SPEND;
    return plus(counted, minus(minus(executionSpent, this.spentBefore), this.#snapshot.recorded));
  }

  #spentOf(record: ExecutionBudgetRecord, executionSpent: Spend, now: Date): Spend {
    const usd = this.#reservations.forCounter(counterKeyOf(counterOf(record, now)));
    return plus(this.#madeOf(record, executionSpent, now), { usd, tokens: 0 });
  }

  #executionSpent(): Spend {
    return plus(plus(this.spentBefore, this.#io.recorded), spendOf(this.#io.tallied));
  }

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
  check(state: number | Records, path: readonly string[], usage: Records = []): void {
    // a call replayed in an agent's loop is in its state twice, and is one spend (#1843)
    const held = typeof state === "number" ? [] : joinedSpend(state, []);
    const stateSpent = typeof state === "number" ? { usd: state, tokens: 0 } : spendOf(held);
    const written = this.#io.ids.writtenBefore(held);
    const meterSpent = this.#executionSpent();
    const spent = larger(stateSpent, meterSpent);
    checkDeadline(this.deadline, this.clock.now(), { path, spentUsd: usd(spent.usd), usage });
    const counted = larger(minus(stateSpent, written), meterSpent);
    const breach = this.#breachOf(spent, path, usage, counted);
    if (breach !== undefined) throw breach;
  }

  async #write(records: readonly LedgerEntry[]): Promise<void> {
    await this.#io.save(records);
    const values = await this.#read();
    this.#snapshot = { values, recorded: this.#io.commit(records) };
  }

  tally(records: Records, path: readonly string[] = []): Records {
    return this.made.keep(this.tallyForLedger(records, path));
  }

  /** `tally` of what no record of the execution shows, a child's undo: in its budgets and the ledger only (#340). */
  tallyForLedger(records: Records, path: readonly string[] = []): Records {
    // spend recorded elsewhere is in the ledger already: counted when it is taken in (#685)
    if (!this.#io.hasPendingHere(records)) return records;
    // written at once (#727, #732): another instance's check sees it at its next read of the
    // counters; marked with its id, so no pass writes or counts it again
    const { own, kept } = this.#io.tally(records);
    void this.#io.inTurn(() =>
      this.#write(own).catch(() => {
        this.#io.unwritten.push(...own);
      }),
    );
    this.#stopIfExhausted(path);
    return kept;
  }

  /** Stops the calls in flight once the money spent reaches a budget: a price only reserved, their own among them, stops none (#1609). */
  #stopIfExhausted(path: readonly string[]): void {
    const spent = this.#executionSpent();
    const now = this.clock.now();
    const place = { path, executionSpent: spent.usd, usage: [] };
    const breach = firstBreachOf(this.records, (record) => this.#madeOf(record, spent, now), place);
    if (breach !== undefined) this.#exhausted.abort(breach);
  }

  /**
   * Books `record`, spend an earlier pass or another execution may have booked under its `ledgerKey` (#1843: a completed
   * call replayed), and lets the reservation of its call go as it is counted: from the read after the write, never tallied
   * beside a counter that may hold it. A write that failed is made again at the next read, to the same `counters`.
   */
  async bookOnce(
    record: UsageRecord,
    counters: readonly CostCounter[],
    idempotencyKey: string,
  ): Promise<UsageRecord> {
    const to = counters.length > 0 ? counters : this.countersNow();
    if (to.length === 0) return record;
    const kept = this.#io.owe(record, to, this.releaseReservation.bind(this, idempotencyKey));
    await this.settled().catch(() => undefined);
    if (!this.#io.isOwing) this.#stopIfExhausted([]);
    return kept;
  }

  settled(): Promise<void> {
    return this.#io.inTurn(() => this.#flushUnwritten());
  }

  #left(cap: "maxSpend" | "maxTokens", spent: Spend): number {
    const now = this.clock.now();
    return leastLeft(this.records, cap, (record) => this.#spentOf(record, spent, now));
  }

  breachIf(extra: Spend): LimitError.Budget | undefined {
    return this.#breachOf(plus(this.#executionSpent(), extra), [], []);
  }

  remaining(): number {
    return this.#left("maxSpend", this.#executionSpent());
  }

  remainingTokens(): number {
    return this.#left("maxTokens", this.#executionSpent());
  }

  budgetUsd(): number {
    return this.#left("maxSpend", this.spentBefore) + this.spentBefore.usd;
  }

  async #takeIn(records: readonly UsageRecord[]): Promise<void> {
    await this.#io.takeIn(records, () => this.#read(), this.#keepRead);
  }

  takeRecordedElsewhere(records: readonly UsageRecord[]): Promise<void> {
    if (this.records.length === 0) return Promise.resolve();
    return this.#io.inTurn(async () => {
      // what is owed is counted first: it may be among these (#1843)
      await this.#flushUnwritten();
      await this.#takeIn(this.made.takenIn(this.#io.ids.uncounted(records, true)));
    });
  }

  record(records: readonly UsageRecord[]): Promise<void> {
    if (this.records.length === 0) return Promise.resolve();
    return this.#io.inTurn(async () => {
      await this.#flushUnwritten();
      const own = records.filter(isRecordedHere).map((record) => this.#io.entryOf(record));
      const elsewhere = this.#io.ids.uncounted(records, false);
      this.#io.recorded = plus(this.#io.recorded, spendOf(own));
      if (own.length > 0) await this.#io.save(own);
      await this.#takeIn(elsewhere);
    });
  }
}
