import { randomUUID } from "node:crypto";
import { ledgerMarkOf, writtenLedgerIdOf, writtenLedgerIdsOf } from "../finops/ledger-mark.js";
import type { PassSpend } from "../finops/pass-spend.js";
import { unrecordedOf } from "../finops/record-stream.js";
import { totalCost, totalTokens, type UsageRecord } from "../finops/usage.js";
import type {
  BudgetAccount,
  CostCounter,
  LedgerEntry,
} from "../infrastructure/cost-ledger.repository.js";
import { usd } from "../units/index.js";
import { asShadowSpend } from "../experiments/shadow-run.js";
import type { Class } from "../components/injection.js";
import type { Clock } from "../infrastructure/clock.js";
import type { CostLedgerRepository } from "../infrastructure/cost-ledger.repository.js";
import type { OutboundCallRepository } from "../infrastructure/outbound-call.repository.js";
import { budgetOf, BudgetScope, type BudgetHandler, type BudgetMeta } from "./budget.js";
import type { BudgetPeriod } from "./budget.js";
import { periodStartOf } from "./budget-period.js";
import type { Spend } from "./budget-spend.js";
import type { LimitError } from "../core/error-families/limit-errors.js";
import { overlaidAttachedOf } from "./budget-rules.js";
import type { OverlaidBudgets } from "./budget-overlay.js";
import type { ExecutionDeadline } from "./execution-deadline.js";

/** What a check of an execution's budgets needs: no I/O, the counters as last read. */
export interface BudgetCheck {
  /**
   * Throws the first exhausted budget's `LimitError.Budget`; `state` is the execution's spend as
   * its state holds it — its records (so spend an earlier pass wrote as it was made counts once,
   * #727), or their total.
   */
  readonly check: (
    state: number | readonly UsageRecord[],
    path: readonly string[],
    usage?: readonly UsageRecord[],
  ) => void;
  /**
   * Counts spend the moment it is made (#338), before it reaches the execution's state: every
   * branch of the pass sees it at its next check, and a tally that exhausts a budget aborts the
   * in-flight calls of the pass's launches. It is written to the ledger at once (#727, #732): the
   * records it returns are the ones to keep in the state — marked as in the ledger, so nothing
   * writes them again.
   */
  readonly tally: (
    records: readonly UsageRecord[],
    path?: readonly string[],
  ) => readonly UsageRecord[];
  /** All the pass spent (#1872): what a stopped step's spend is read from. */
  readonly made?: PassSpend;
  /** Aborted, with its `LimitError.Budget` as the reason, when a tally exhausts a budget. */
  readonly exhausted: AbortSignal;
  /**
   * What the execution may still spend, in USD — the least any of its budgets has left (#398: the
   * `budget.remaining` its mesh calls claim); `Infinity` without budgets.
   */
  readonly remaining?: () => number;
  /** What the execution may still use in tokens — the least any of its budgets has left (#1318); `Infinity` without a token limit. */
  readonly remainingTokens?: () => number;
  /** The execution's deadline (#398 PR 2), when it has one: what its mesh calls claim of it. */
  readonly deadline?: ExecutionDeadline | undefined;
  /**
   * The budget the execution would exhaust if it spent `extra` more now, as its error (#1519: an embeddings
   * batch's worst case is checked before it is sent); none when every budget has room for it.
   */
  readonly breachIf?: (extra: Spend) => LimitError.Budget | undefined;
  /** The counters of the execution's budgets at `now` (#1843). */
  readonly countersNow?: (now?: Date) => readonly CostCounter[];
  /**
   * Checks room for `costUsd` and reserves it locally in this pass under `idempotencyKey` until stored or released (#1843).
   * Throws `LimitError.Budget` when no room remains. What it returns undoes it.
   */
  readonly reserve?: (
    idempotencyKey: string,
    costUsd: number,
    counters: readonly CostCounter[],
  ) => () => void;
  /** Drops a local or cached reservation for `idempotencyKey` once settled or aborted before storage (#1843). */
  readonly releaseReservation?: (idempotencyKey: string) => void;
}

/** Spend kept as it is: nothing writes it. */
function unchanged(records: readonly UsageRecord[]): readonly UsageRecord[] {
  return records;
}

/** No budgets (an agent loop run on its own). */
export const NO_BUDGET_CHECK: BudgetCheck = {
  check: () => undefined,
  tally: unchanged,
  exhausted: new AbortController().signal,
};

/** One budget of an execution as it keeps it: plain data (checkpointed), the amount read at its start. */
export interface ExecutionBudgetRecord {
  readonly budget: { readonly name: string };
  readonly scope: BudgetScope;
  /** A tenant or application budget's period; none for an execution budget. */
  readonly period?: BudgetPeriod;
  /** The application's name, the `tenantId`, or the root execution's id. */
  readonly key: string;
  /** The dollar cap read at the start of the execution; `undefined`: the budget has no dollar cap. */
  readonly maxSpend?: number | undefined;
  /** The token cap read at the start of the execution (#1318); `undefined`: no token cap. */
  readonly maxTokens?: number | undefined;
}

export { budgetExceededErrorOf, exhaustedUnitOf, isSpendExhausted } from "./budget-spend.js";

export const accountOf = (record: ExecutionBudgetRecord): BudgetAccount => ({
  budget: record.budget.name,
  scope: record.scope,
  key: record.key,
});

/** The counter a record's spend goes to at `moment`: its period's, or the execution's own. */
export const counterOf = (record: ExecutionBudgetRecord, moment: Date): CostCounter => ({
  ...accountOf(record),
  period: record.period === undefined ? "" : periodStartOf(record.period, moment),
});

/**
 * The counters as one read saw them, and how much of the execution's own spend that read holds: what
 * this pass had written by then and what it took in as written elsewhere (#685). A read and a write
 * of the meter never overlap, so `recorded` is exactly the part of the pass's spend in `values`.
 */
export interface CounterSnapshot {
  readonly values: ReadonlyMap<string, Spend>;
  readonly recorded: Spend;
}

/**
 * `record` as an entry of the ledger under `ledgerId`, made at `madeAt`, its cost in `Usd` (#817)
 * — a spend of its own identity (`ledgerKey`, #810) under that one instead: whichever pass writes
 * it, the ledger adds it once.
 */
export const ledgerEntryOf = (
  record: UsageRecord,
  ledgerId: string,
  madeAt: Date,
): LedgerEntry => ({
  // made inside a shadow run (#1665), it is the experiment's spend
  ...asShadowSpend(record),
  costUsd: usd(record.costUsd),
  ledgerId: record.ledgerKey?.id ?? ledgerId,
  madeAt: record.ledgerKey?.madeAt ?? madeAt,
});

/** A record this pass writes to the ledger; one recorded elsewhere is there already (#333 PR 3). */
export const isRecordedHere = (record: UsageRecord): boolean => ledgerMarkOf(record) === undefined;

/** A budget class with what `@Budget` says of it. */
interface ListedBudget {
  readonly type: Class;
  readonly meta: BudgetMeta;
}

/** An application's budgets, as one workflow of it runs them. */
export interface ApplicationBudgets extends OverlaidBudgets {
  /** Every `@Budget` of the application: the ones it lists and the ones its workflows attach (#1318). */
  readonly budgets: readonly Class[];
  /** The ones some workflow attaches with `@Workflow({ budget })`: only that workflow's own, never a default. */
  readonly attached?: readonly Class[] | undefined;
  /** The application's name: the key of its application budgets. */
  readonly applicationName: string;
  /** The budget instance (the container's, or a test's mock). */
  readonly resolve: (budget: Class) => BudgetHandler;
  readonly ledger: CostLedgerRepository;
  /** Outbound calls store (#1843): pending calls' declared prices stay reserved against the budgets. */
  readonly outboundCalls?:
    | Pick<
        OutboundCallRepository,
        | "findAllByTenantIdAndRootExecutionId"
        | "findAllByTenantIdAndStatus"
        | "findAllPendingByCounters"
      >
    | undefined;
  /** The application's `Clock` (#262): the period a call is counted in. */
  readonly clock: Clock;
}

const listed = (budgets: readonly (Class | undefined)[]): readonly ListedBudget[] =>
  budgets.flatMap((type) => {
    const meta = budgetOf(type);
    return meta === undefined ? [] : [{ type: type as never, meta }];
  });

/**
 * The budgets of an execution of `workflow` started directly: its own execution budget (else the
 * default one), every tenant budget, every application budget — in the order listed.
 */
export function budgetsOfExecution(
  {
    budgets,
    attached: attachedByAny,
    budgetOverlays,
  }: Pick<ApplicationBudgets, "budgets" | "attached" | "budgetOverlays">,
  workflow: Class,
): readonly ListedBudget[] {
  const attached = listed([overlaidAttachedOf(workflow, budgetOverlays)]);
  const all = listed(budgets);
  const execution = all.filter((budget) => budget.meta.scope === BudgetScope.Execution);
  const ownAttached = attached.find((budget) => budget.meta.scope === BudgetScope.Execution);
  const own = ownAttached ?? execution.find((budget) => budget.meta.workflow === workflow);
  const chosen =
    own ??
    execution.find(
      (budget) =>
        budget.meta.workflow === undefined && attachedByAny?.includes(budget.type) !== true,
    );
  const kept = all.filter(
    (budget) => budget.meta.scope !== BudgetScope.Execution || budget === chosen,
  );
  // a budget the workflow attaches is found without being listed; one listed counts once
  const found = attached.filter((budget) => !kept.some((one) => one.type === budget.type));
  return [...kept, ...found];
}

/** Whose spend an execution's budget counts. */
export interface ExecutionKeys {
  readonly applicationName: string;
  readonly tenantId: string;
  readonly executionId: string;
}

/** The key of a budget of `scope`: the application's name, the `tenantId` or the execution's id. */
export const budgetKeyOf = (scope: BudgetScope, keys: ExecutionKeys): string =>
  scope === BudgetScope.Application
    ? keys.applicationName
    : scope === BudgetScope.Tenant
      ? keys.tenantId
      : keys.executionId;

/**
 * The spend a pass counts by its `ledgerId` (#727): the ids it gives what it writes as it is made,
 * what it took in, and what its state held at its start. An id is this pass's own — a random prefix
 * of the pass and a number —, never derived from where the spend was made: spend made again, by a
 * later pass running a step again after a crash or a takeover, was billed again and counts again
 * under a new id. Only a record already kept — in a state an earlier pass made durable (restored
 * into this pass, or what it spent before), or taken in from a child on another instance — carries
 * an id the ledger has, and counts once.
 */
export class LedgerIds {
  readonly #counted = new Set<string>();
  readonly #prefix = randomUUID();
  #next = 0;
  /** Spend recorded elsewhere without a `ledgerId`, taken in before it reached `record`. */
  // Stryker disable next-line ArrayDeclaration: a stray string's multiset key is all nulls, which no usage record has, so it takes nothing out
  #takenIn: UsageRecord[] = [];

  constructor(counted: readonly UsageRecord[]) {
    this.count(counted);
  }

  /** A new id of this pass: counted once the spend under it is (`count`), so spend only owed is not taken for counted. */
  mint(): string {
    // Stryker disable next-line UpdateOperator: counting down gives every id of the pass its own number as well
    return `${this.#prefix}:${String(this.#next++)}`;
  }

  /** Whether the entry `ledgerId` is counted in this pass. */
  has(ledgerId: string): boolean {
    return this.#counted.has(ledgerId);
  }

  /** Counts the ids of `records`. */
  count(records: readonly UsageRecord[]): void {
    for (const ledgerId of writtenLedgerIdsOf(records)) this.#counted.add(ledgerId);
  }

  /**
   * Of the spend a state holds, what an earlier pass of the tree wrote as it was made and this
   * pass has not counted (a takeover's restored writes, an agent loop continued from its
   * checkpoint): in the ledger before this pass's first read, so every read of it holds it.
   */
  writtenBefore(state: readonly UsageRecord[]): Spend {
    const written = state.filter((record) => {
      const ledgerId = writtenLedgerIdOf(record);
      return ledgerId !== undefined && !this.#counted.has(ledgerId);
    });
    return { usd: totalCost(written), tokens: totalTokens(written) };
  }

  /**
   * Of spend in the ledger (recorded elsewhere), what this pass has not counted yet: a record with
   * a `ledgerId` once by its id (#727), one without by the multiset of what was taken in before
   * (#685) — `isTakingIn` takes those in now, before the state shows them.
   */
  uncounted(records: readonly UsageRecord[], isTakingIn: boolean): readonly UsageRecord[] {
    const fresh: UsageRecord[] = [];
    const ids = new Set<string>();
    const unnamed: UsageRecord[] = [];
    for (const record of records) {
      if (isRecordedHere(record)) continue;
      const ledgerId = writtenLedgerIdOf(record);
      if (ledgerId === undefined) unnamed.push(record);
      else if (!this.#counted.has(ledgerId) && !ids.has(ledgerId)) {
        ids.add(ledgerId);
        fresh.push(record);
      }
    }
    if (isTakingIn) {
      this.#takenIn.push(...unnamed);
      return [...fresh, ...unnamed];
    }
    const notTakenIn = unrecordedOf(unnamed, this.#takenIn);
    this.#takenIn = [...unrecordedOf(this.#takenIn, unnamed)];
    return [...fresh, ...notTakenIn];
  }
}
