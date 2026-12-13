import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  earliestStartOf,
  keyOf,
  periodExceeded,
  readLedger,
  remainingOf,
  spentIn,
  SPEND_RECORD_KIND,
  SPEND_RECORD_SCHEMA_VERSION,
  type PeriodCap,
  type SpendRecord,
  type SpendStore,
} from "../eval/period-spend-ledger.js";
import {
  DEFAULT_SPEND_PREFIX,
  spendLedgerOf,
  type SpendLedgerPlace,
} from "../eval/period-spend-store.js";
import { trustedEnvOf, type CommandContext } from "./context.js";
import { CliError } from "./errors.js";
import { evalPlanOf } from "./gate-eval-plan.js";
import { clampedPolicy, periodCapsOf, type Allowance } from "./gate-period-caps.js";
import type { StageSpend } from "./gate-stage-spend.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";
import { packageDirOf } from "./project-env.js";

/**
 * The period limit of a gate's eval (#726, decision 20): before the stage calls a model, what the window already holds is
 * summed from the ledger, the stage's own limits are clamped to what is left, and a reservation of that much is written —
 * so the stage's meter stops before the period is breached. Nothing left is exit 8 at $0
 * (`[eval.period-budget-exceeded]`). Two runs that reserve at once both re-read the ledger after writing: whichever sees
 * the window past its limit backs off at $0, so the limit holds whatever the interleaving (each run writes before it
 * reads again, so of two racing runs at least one sees the other). The reservation is settled with what the stage spent;
 * a run that dies before its settlement keeps its whole reservation counted.
 */

/** The allowance, or the refusal: a cap with nothing left stops the run before any reservation. */
function allowanceOf(
  policy: GatesPolicy,
  trigger: Trigger,
  caps: readonly PeriodCap[],
  records: readonly SpendRecord[],
  now: Date,
): Allowance {
  const plan = evalPlanOf(policy, trigger);
  let usd = plan.maxSpendUsd ?? Infinity;
  let tokens = plan.maxTokens;
  for (const cap of caps) {
    const spent = spentIn(records, cap, trigger, now);
    const left = remainingOf(cap, spent);
    if (left.usd <= 0 || left.tokens < 1)
      throw periodExceeded(
        `the ${cap.scope === "gate" ? `gates.${trigger}` : "eval"}.maxSpendPerPeriod limit of the ${cap.window} window is spent ($${spent.usd.toFixed(4)}, ${String(spent.tokens)} tokens of ${limitText(cap)}): no model was called`,
      );
    usd = Math.min(usd, left.usd);
    tokens = Math.min(tokens, Math.floor(left.tokens));
  }
  return { usd: Number.isFinite(usd) ? usd : undefined, tokens };
}

const limitText = (cap: PeriodCap): string =>
  [
    ...(cap.maxSpendUsd === undefined ? [] : [`$${String(cap.maxSpendUsd)}`]),
    ...(cap.maxTokens === undefined ? [] : [`${String(cap.maxTokens)} tokens`]),
  ].join(" and ");

/** Whether a cap is past its limit (a millionth of a dollar of rounding allowed). */
function isOver(
  records: readonly SpendRecord[],
  cap: PeriodCap,
  trigger: Trigger,
  now: Date,
): boolean {
  const left = remainingOf(cap, spentIn(records, cap, trigger, now));
  // counted in millionths of a dollar: float rounding below that is no breach (the allowance is floored to the millionth)
  return Math.round(left.usd * 1e6) < 0 || left.tokens < 0;
}

/** Who this run is: CI's run and attempt from the trusted environment, and one id of its own. */
function identityOf(
  context: CommandContext,
): Pick<SpendRecord, "runId" | "attempt" | "invocation"> {
  const env = trustedEnvOf(context.io);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  return {
    runId: env.GITHUB_RUN_ID ?? "local",
    attempt: Number.isInteger(attempt) && attempt > 0 ? attempt : 1,
    invocation: randomUUID(),
  };
}

/** Where the ledger is; a policy with a cap and no store never gets here (`gate check` refused it first). */
function placeOf(context: CommandContext, policy: GatesPolicy): SpendLedgerPlace {
  const { spendStore } = policy;
  if (spendStore === undefined)
    throw new CliError(
      "gate",
      "gate.failed",
      "maxSpendPerPeriod needs spendStore: see [gate.period-budget-needs-store]",
    );
  const root = packageDirOf(context.io.cwd) ?? resolve(context.io.cwd);
  return spendLedgerOf(
    spendStore,
    root,
    trustedEnvOf(context.io),
    context.io.fetch ?? globalThis.fetch,
  );
}

/** What a stage the guard runs reports. */
export interface BudgetedStage {
  readonly spent?: StageSpend;
}

/** The settlement of a run's reservation; one that cannot be written leaves the reservation counted, and says so. */
function settlerOf(
  context: CommandContext,
  store: SpendStore,
  prefix: string,
  reservation: SpendRecord,
): (spent: StageSpend) => Promise<void> {
  return async (spent) => {
    const settled: SpendRecord = {
      ...reservation,
      phase: "settled",
      spentUsd: spent.usd,
      spentTokens: spent.tokens,
    };
    try {
      await store.create(keyOf(prefix, settled), `${JSON.stringify(settled)}\n`);
    } catch (error) {
      // the reservation stands: the ledger counts the run's whole limit, never less than it spent
      context.warn(
        `the period spend of this run was not settled (${String(error)}): its whole reservation stays counted`,
      );
    }
  };
}

/** The reservation of what the allowance lets the run spend. */
const reservationOf = (
  context: CommandContext,
  trigger: Trigger,
  allowance: Allowance,
  now: Date,
): SpendRecord => ({
  kind: SPEND_RECORD_KIND,
  schemaVersion: SPEND_RECORD_SCHEMA_VERSION,
  gate: trigger,
  ...identityOf(context),
  phase: "reserved",
  reservedAt: now.toISOString(),
  spentUsd: allowance.usd ?? 0,
  spentTokens: allowance.tokens,
});

/**
 * Runs `stage` under the trigger's period limits; no limit, and it runs as it is. `given` is a store a test hands in. The refusal before any model call is
 * thrown (`eval.period-budget-exceeded`, `eval.spend-ledger-unavailable`): the caller reports it as its stage's stop.
 */
export async function periodBudgeted<T extends BudgetedStage>(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy,
  stage: (policy: GatesPolicy) => Promise<T>,
  now: Date = new Date(),
  given?: SpendStore,
): Promise<T> {
  const caps = periodCapsOf(policy, trigger);
  if (caps.length === 0) return stage(policy);
  const { store, prefix } =
    given === undefined ? placeOf(context, policy) : { store: given, prefix: DEFAULT_SPEND_PREFIX };
  const from = earliestStartOf(caps, now);
  const allowance = allowanceOf(
    policy,
    trigger,
    caps,
    await readLedger(store, prefix, from, now),
    now,
  );
  const reservation = reservationOf(context, trigger, allowance, now);
  await store.create(keyOf(prefix, reservation), `${JSON.stringify(reservation)}\n`);
  const settle = settlerOf(context, store, prefix, reservation);
  const after = await readLedger(store, prefix, from, now);
  if (caps.some((cap) => isOver(after, cap, trigger, now))) {
    await settle({ usd: 0, tokens: 0 });
    throw periodExceeded(
      "another gate run reserved the same period limit at the same time and the two do not fit: this one backs off at $0 — run it again once the other settled",
    );
  }
  let spent: StageSpend = { usd: reservation.spentUsd, tokens: reservation.spentTokens };
  try {
    const ran = await stage(clampedPolicy(policy, trigger, allowance));
    if (ran.spent !== undefined) spent = ran.spent;
    return ran;
  } finally {
    await settle(spent);
  }
}
