import type { DataMap } from "./data-map.js";
import { COST_LEDGER_DATA_MAP } from "./store-data-maps.js";
import { StoreError } from "../core/error-families/store-errors.js";
import { isDate } from "node:util/types";
import type { BudgetScope } from "../budgets/budget.js";
import { Injectable } from "../components/decorators.js";
import { totalCost, totalTokens, type UsageRecord } from "../finops/usage.js";
import { usd, type Usd } from "../units/index.js";

/**
 * Infrastructure (#261, S28): where the spend of the application is counted for its budgets. One
 * per application, listed only in `@Application({ providers })`; the built-in default is in memory.
 * Your own `extends CostLedgerRepository`.
 */

/** Whose spend one budget counts: the budget, its scope and the scope's key. */
export interface BudgetAccount {
  /** The budget's `name` (`tenant-daily-budget`). */
  readonly budget: string;
  /** What the budget limits: an execution, a tenant or the application. */
  readonly scope: BudgetScope;
  /** The application's name, the `tenantId`, or the root execution's id. */
  readonly key: string;
}

/** One counter: an account's spend in one period. */
export interface CostCounter extends BudgetAccount {
  /**
   * The first UTC day of the period (`2026-10-12` for a week that starts on Monday the 12th);
   * empty for an execution budget, which has no period.
   */
  readonly period: string;
}

/**
 * What a counter holds (#1318): the dollars and the tokens spent. A call that cost nothing but used
 * tokens (an unpriced CLI or local model) adds to `tokens` only.
 */
export interface BudgetUsage {
  readonly spent: Usd;
  /** Input plus output tokens (`tokensOf`): what `maxTokens` counts. */
  readonly tokens: number;
}

/**
 * A budget's limits as the ledger keeps them (#1318): either may be absent (a token-only budget has
 * no `maxSpend`, a USD-only budget no `maxTokens`). Both absent is no limit.
 */
export interface BudgetLimit {
  readonly maxSpend?: Usd | undefined;
  readonly maxTokens?: number | undefined;
}

/** A counter that has never been written. */
export const NO_USAGE: BudgetUsage = { spent: usd(0), tokens: 0 };

/**
 * One call's spend as the ledger keeps it (#727, #771, #817): its usage record with its identity in
 * the ledger — `ledgerId`, an id of the pass that made it — and the date it was made, `madeAt` (the
 * `Clock`), its cost in `Usd`. What `CostLedgerRepository.saveAll` takes: a record without an id
 * does not compile.
 */
export type LedgerEntry = UsageRecord & {
  /** The entry's identity: a save of an id the ledger holds adds nothing. */
  readonly ledgerId: string;
  /** When its spend was made: what the ledger prunes by (#771). */
  readonly madeAt: Date;
  /** What the call cost. */
  readonly costUsd: Usd;
};

export abstract class CostLedgerRepository {
  /**
   * Whether the store answers (#300): resolves when it is reachable, rejects with why not. One fast
   * round trip (`SELECT 1`, a `PING`), never a scan — `app.checkReadiness()` calls it under a
   * timeout of its own.
   */
  abstract ping(): Promise<void>;
  /**
   * What the counter holds: the spend and the tokens of its account in its period, `NO_USAGE` for a
   * new one.
   */
  abstract findUsageByCounter(counter: CostCounter): Promise<BudgetUsage>;

  /**
   * Adds the cost and the tokens of these entries to every counter, atomically per counter (#727, #817): each
   * entry is the spend of one call under its `ledgerId`, added once — a later save of the same id,
   * on any instance and also one that races it, adds nothing — and kept, dated by its `madeAt`
   * (#771), with the counters it was added to, in one atomic write. Only a `LedgerEntry` is taken:
   * a record without an id does not compile, and a JS caller's is refused
   * (`StoreError.LedgerEntryInvalid`, `assertLedgerEntries`) before anything is added.
   *
   * An entry dated before the store's pruning mark (the latest cutoff of `deleteByMadeAtBefore`)
   * that the store does not hold may have been pruned after it was counted: the save rejects with
   * `StoreError.LedgerEntryExpired` and adds nothing — never counted again. The mark is read with the
   * insert, atomically against a prune (#771).
   */
  abstract saveAll(
    counters: readonly CostCounter[],
    entries: readonly LedgerEntry[],
  ): Promise<void>;

  /**
   * Prunes the entries (#771): raises the store's pruning mark to `cutoff` (never lowers it) and
   * removes every entry dated (`madeAt`) before the mark, atomically against a save — from then on
   * a save of an id dated before the mark that the store does not hold rejects. The counters are
   * never touched. Called by the recovery sweep with `now − @Application({ retention: { costLedgerEntries } })`.
   */
  abstract deleteByMadeAtBefore(cutoff: Date): Promise<void>;

  /**
   * The limits an execution last read for the account — the last known limits, for a report outside
   * an execution (the framework never reads a budget's limits there); `undefined` when none did.
   */
  abstract findLimitByAccount(account: BudgetAccount): Promise<BudgetLimit | undefined>;

  /** Keeps the limits an execution read for the account (the last one wins). */
  abstract saveLimit(account: BudgetAccount, limit: BudgetLimit): Promise<void>;
}

/** The row key of an account (`\u0000` never occurs in a name or an id). */
export const accountKeyOf = (account: BudgetAccount): string =>
  [account.budget, account.scope, account.key].join("\u0000");

/** What is wrong with `entry` as a `LedgerEntry`, or `undefined` when nothing is. */
function invalidityOf(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null) return "it is not an object";
  const ledgerId: unknown = Reflect.get(entry, "ledgerId");
  const madeAt: unknown = Reflect.get(entry, "madeAt");
  const costUsd: unknown = Reflect.get(entry, "costUsd");
  if (typeof ledgerId !== "string" || ledgerId === "") return "it has no ledgerId";
  // a Date of any realm (a driver's, a test's vm), never a string or a number of ms
  if (!isDate(madeAt) || Number.isNaN(madeAt.getTime()))
    return `its madeAt is no valid Date: ${String(madeAt)}`;
  if (!Number.isFinite(costUsd) || Number(costUsd) < 0)
    return `its costUsd is no finite amount ≥ 0: ${String(costUsd)}`;
  return tokenInvalidityOf(entry);
}

/** Tokens that are no count would poison a token budget's counter — NaN is never reached (#1318). */
function tokenInvalidityOf(entry: object): string | undefined {
  for (const field of ["inputTokens", "outputTokens"] as const) {
    const tokens: unknown = Reflect.get(entry, field);
    if (!Number.isFinite(tokens) || Number(tokens) < 0)
      return `its ${field} is no finite count ≥ 0: ${String(tokens)}`;
  }
  return undefined;
}

/** The refusal of a save of `entries` (#817): of the first that is no `LedgerEntry`, if any. */
export function invalidLedgerEntryErrorOf(
  entries: readonly unknown[],
): StoreError.LedgerEntryInvalid | undefined {
  for (const [index, entry] of entries.entries()) {
    const reason = invalidityOf(entry);
    if (reason !== undefined) return new StoreError.LedgerEntryInvalid({ index, reason });
  }
  return undefined;
}

/**
 * Refuses a save of anything but `LedgerEntry` values (#817) — what a store calls first in
 * `saveAll`, before it reads or writes anything: throws `StoreError.LedgerEntryInvalid` for the
 * first that lacks an id, a valid `madeAt` or a valid `costUsd`. The core only saves entries; a
 * JS caller (or a cast) is the one this stops.
 */
export function assertLedgerEntries(
  entries: readonly unknown[],
): asserts entries is readonly LedgerEntry[] {
  const refused = invalidLedgerEntryErrorOf(entries);
  if (refused !== undefined) throw refused;
}

/**
 * Throws `TypeError` unless `date` is a valid `Date` (#817): a cutoff or a mark that is no date
 * compares false with every entry — nothing pruned, nothing refused — so it is never taken.
 */
export function assertValidDate(date: unknown, what: string): asserts date is Date {
  const invalid = invalidDateErrorOf(date, what);
  if (invalid !== undefined) throw invalid;
}

/**
 * Refuses a prune's cutoff that is no valid `Date` (#869) — what a store calls first in
 * `deleteByMadeAtBefore`, before it reads or writes anything: throws
 * `StoreError.LedgerCutoffInvalid`.
 */
export function assertLedgerCutoff(cutoff: unknown): asserts cutoff is Date {
  const refused = invalidLedgerCutoffErrorOf(cutoff);
  if (refused !== undefined) throw refused;
}

/** The refusal of a prune's `cutoff` (#869) when it is no valid `Date`, else `undefined`. */
export function invalidLedgerCutoffErrorOf(
  cutoff: unknown,
): StoreError.LedgerCutoffInvalid | undefined {
  const invalid = invalidDateErrorOf(cutoff, "the cutoff");
  return invalid === undefined
    ? undefined
    : new StoreError.LedgerCutoffInvalid({ reason: invalid.message });
}

/** The refusal of `date` as `what` (#817) when it is no valid `Date`, else `undefined`. */
export function invalidDateErrorOf(date: unknown, what: string): TypeError | undefined {
  return isDate(date) && !Number.isNaN(date.getTime())
    ? undefined
    : new TypeError(`${what} is no valid Date: ${String(date)}`);
}

/**
 * Of `entries`, what a save adds (#727): each one whose id `isNew` keeps now — `isNew` inserts the
 * id (made at `madeAt`, #771) if absent and answers whether it did, so an id asked twice, in one
 * save too, counts once. A store asks inside the transaction that adds the cost, after
 * `assertLedgerEntries` and `expiredEntriesOf`.
 */
export const unrecordedEntriesOf = (
  entries: readonly LedgerEntry[],
  isNew: (ledgerId: string, madeAt: Date) => boolean,
): readonly LedgerEntry[] => entries.filter((entry) => isNew(entry.ledgerId, entry.madeAt));

/**
 * Of `entries`, the ids a save must refuse (#771): entries made before the store's pruning mark
 * `prunedBefore` (`undefined`: nothing pruned yet) that it does not hold (`isHeld`) — each once. A
 * store asks inside the transaction that adds the cost, after reading the mark there.
 */
export function expiredEntriesOf(
  entries: readonly LedgerEntry[],
  prunedBefore: Date | undefined,
  isHeld: (ledgerId: string) => boolean,
): readonly string[] {
  if (prunedBefore === undefined) return [];
  // a mark that is no date refuses nothing by comparison: it fails closed instead
  assertValidDate(prunedBefore, "the pruning mark");
  const expired = new Set<string>();
  for (const { ledgerId, madeAt } of entries)
    if (madeAt.getTime() < prunedBefore.getTime() && !isHeld(ledgerId)) expired.add(ledgerId);
  return [...expired];
}

/** The row key of a counter. */
export const counterKeyOf = (counter: CostCounter): string =>
  `${accountKeyOf(counter)}\u0000${counter.period}`;

/**
 * The built-in default: counters in memory — each application instance counts on its own and the
 * counters reset on restart. Never written to disk.
 */
@Injectable()
export class InMemoryCostLedgerRepository extends CostLedgerRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = COST_LEDGER_DATA_MAP;

  readonly #spent = new Map<string, { usd: number; tokens: number }>();
  readonly #limits = new Map<string, BudgetLimit>();
  /** Each entry's `ledgerId` and when it was made, in ms (kept as a number: no caller's `Date`). */
  readonly #entries = new Map<string, number>();
  /** The pruning mark (#771), in ms: entries made before it were, or may have been, removed. */
  readonly #mark = { prunedBefore: Number.NEGATIVE_INFINITY };

  ping(): Promise<void> {
    return Promise.resolve();
  }

  findUsageByCounter(counter: CostCounter): Promise<BudgetUsage> {
    const held = this.#spent.get(counterKeyOf(counter));
    return Promise.resolve(
      held === undefined ? NO_USAGE : { spent: usd(held.usd), tokens: held.tokens },
    );
  }

  saveAll(counters: readonly CostCounter[], entries: readonly LedgerEntry[]): Promise<void> {
    // a JS caller's record without an identity is refused before anything (#817)
    const invalid = invalidLedgerEntryErrorOf(entries);
    if (invalid !== undefined) return Promise.reject(invalid);
    // nothing to add it to: no entry kept, so a later save of it counts (#727)
    if (counters.length === 0) return Promise.resolve();
    // an entry it may have pruned is refused, the whole save with it (#771)
    // Stryker disable next-line ArrowFunction: in memory no entry made before the mark is held — the prune that set it removed them, and no save keeps one — so "held" is never asked true
    const isHeld = (id: string): boolean => this.#entries.has(id);
    const { prunedBefore } = this.#mark;
    const mark = Number.isFinite(prunedBefore) ? new Date(prunedBefore) : undefined;
    const expired = expiredEntriesOf(entries, mark, isHeld);
    if (
      expired.length > 0 &&
      // Stryker disable next-line ConditionalExpression: an expired entry needs a mark — `expiredEntriesOf` names none without one; the check only narrows its type
      mark !== undefined
    )
      return Promise.reject(
        new StoreError.LedgerEntryExpired({ ledgerIds: expired, prunedBefore: mark }),
      );
    const added = unrecordedEntriesOf(entries, (id, madeAt) =>
      this.#isNewEntry(id, madeAt.getTime()),
    );
    const spent = totalCost(added);
    const tokens = totalTokens(added);
    for (const counter of counters) {
      const key = counterKeyOf(counter);
      const held = this.#spent.get(key) ?? { usd: 0, tokens: 0 };
      this.#spent.set(key, { usd: held.usd + spent, tokens: held.tokens + tokens });
    }
    return Promise.resolve();
  }

  /** Whether `ledgerId` is new: kept from now on, made at `madeAt` (ms). */
  #isNewEntry(ledgerId: string, madeAt: number): boolean {
    if (this.#entries.has(ledgerId)) return false;
    this.#entries.set(ledgerId, madeAt);
    return true;
  }

  deleteByMadeAtBefore(cutoff: Date): Promise<void> {
    // a cutoff that is no date would lower the mark: refused with the ledger's code (#817, #869)
    const refused = invalidLedgerCutoffErrorOf(cutoff);
    if (refused !== undefined) return Promise.reject(refused);
    this.#mark.prunedBefore = Math.max(this.#mark.prunedBefore, cutoff.getTime());
    for (const [ledgerId, madeAt] of this.#entries)
      if (madeAt < this.#mark.prunedBefore) this.#entries.delete(ledgerId);
    return Promise.resolve();
  }

  findLimitByAccount(account: BudgetAccount): Promise<BudgetLimit | undefined> {
    return Promise.resolve(this.#limits.get(accountKeyOf(account)));
  }

  saveLimit(account: BudgetAccount, limit: BudgetLimit): Promise<void> {
    this.#limits.set(accountKeyOf(account), limit);
    return Promise.resolve();
  }
}
