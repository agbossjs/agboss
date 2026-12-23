import { AsyncLocalStorage } from "node:async_hooks";
import type { UsageRecord } from "../finops/usage.js";

/** Why a shadow's model call was not made: the provider is close to its limit, or its breaker is not closed. */
export type ShedReason = "rate_limit" | "circuit_open";

/** Why a shadow was given up: its calls shed, no slot of `maxConcurrentShadows` free, or a wait for a worker past its slot. */
export type ShadowDropReason = ShedReason | "max_concurrent" | "stale";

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
