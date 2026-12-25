import { AsyncLocalStorage } from "node:async_hooks";
import type { UsageRecord } from "../finops/usage.js";

/** Why a shadow's model call was not made: the provider is close to its limit, or its breaker is not closed. */
export type ShedReason = "rate_limit" | "circuit_open";

/** Why a shadow was given up: its calls shed, no slot of `maxConcurrentShadows` free, or a wait for a worker past its slot. */
export type ShadowDropReason = ShedReason | "max_concurrent" | "stale";

/**
 * Why a shadow is no comparison with control: something control never meets ended it, not the variant. `rate_limit` and
 * `circuit_open`: it gave way to live traffic; `refused`: it reached what a dry run cannot answer; `spend_cap`: its variant's shadows
 * spent their `maxSpendUsd`; `stopped`: its variant was closed, its data erased or its worker stopped; `stale`: it waited too long.
 */
export type NotComparedReason = ShedReason | "refused" | "spend_cap" | "stopped" | "stale";

/** What a rollup counts such a shadow by, among the error codes of its variant's hour: it is in no other counter. */
const NOT_COMPARED = "not-compared:";

export const notComparedCodeOf = (reason: NotComparedReason): string => `${NOT_COMPARED}${reason}`;

/** The reason a rollup's error code counts, when it is one of these. */
export const notComparedReasonOf = (code: string): string | undefined =>
  code.startsWith(NOT_COMPARED) ? code.slice(NOT_COMPARED.length) : undefined;

/**
 * The shadow run the code is in (#1665, ADR-0048): entered around the dry run of a mirrored execution, so it reaches its
 * branches, its children and every call they make. What it spends is metered apart from the production budgets, and its model
 * calls give way to live traffic.
 */
export interface ShadowRun {
  readonly experimentId: string;
  readonly variantId: string;
  /** The most the variant's shadows may spend together; none = metered, never stopped. */
  readonly maxSpendUsd?: number | undefined;
  /** The live execution it mirrors: the run reads its thread as it was before that one. */
  readonly sourceExecutionId?: string | undefined;
  /** Told once, when the run's first model call was shed. */
  readonly onShed?: ((reason: ShedReason) => void) | undefined;
  /** Aborts when the run is not wanted any more: whatever it ends with then says nothing of the variant. */
  readonly signal?: AbortSignal | undefined;
}

/** Whether each run is a comparison, decided once: by the first thing that kept it from being one, else by its end. */
const outcomes = new WeakMap<ShadowRun, NotComparedReason | "compared">();

/** `run` is no comparison, whatever it ends with: a flow may take the error on a side path and finish. */
export function notComparedAs(run: ShadowRun, reason: NotComparedReason): void {
  if (!outcomes.has(run)) outcomes.set(run, reason);
}

/** Why the run that ended is no comparison, `undefined` when it is one: the same answer to everybody who asks. */
export function outcomeOf(run: ShadowRun): NotComparedReason | undefined {
  if (run.signal?.aborted === true) notComparedAs(run, "stopped");
  const outcome = outcomes.get(run) ?? "compared";
  outcomes.set(run, outcome);
  return outcome === "compared" ? undefined : outcome;
}

const runs = new AsyncLocalStorage<ShadowRun | undefined>();

/** The shadow run the code is in, if any. */
export const currentShadowRun = (): ShadowRun | undefined => runs.getStore();

/** `work` inside the shadow run `run`. */
export const inShadowRun = <T>(run: ShadowRun, work: () => T): T => runs.run(run, work);

/** The ledger scope a variant's shadow spend is metered in. */
export const shadowScopeOf = ({ experimentId, variantId }: ShadowRun): string =>
  `shadow-experiment:${experimentId}:${variantId}`;

/** What the caller of a shadow's spend starts with: `costCategoryOf` reads it as `shadow-experiment`. */
const SHADOW_CALLER = "shadow-experiment:";

/** `record` as the spend of the shadow run the code is in: `caller` says so; the same record outside one. */
export const asShadowSpend = <T extends Pick<UsageRecord, "caller">>(record: T): T =>
  currentShadowRun() === undefined || record.caller.startsWith(SHADOW_CALLER)
    ? record
    : { ...record, caller: `${SHADOW_CALLER}${record.caller}` };
