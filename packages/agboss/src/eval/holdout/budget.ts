import { monthOf } from "./records.js";

/**
 * The query budget (#1468, decision 127): a calendar UTC month (`YYYY-MM`), `eval.holdoutBudget` of `gates.yaml` (default 10, a suite
 * may set its own), one query being one holdout run of one suite — every suite counts alone, in the signed state of the store.
 */

/** Queries a suite may make in a month when nothing says otherwise. */
export const DEFAULT_HOLDOUT_BUDGET = 10;

/** The gap a suite may show between its visible and its hidden pass rate when nothing says otherwise. */
export const DEFAULT_HOLDOUT_MAX_GAP = 0.1;

/** The UTC month of a moment. */
export const utcMonthOf = (at: Date): string => monthOf(at.toISOString());

/** Whether a budget is a whole number of queries, one or more. */
export const isHoldoutBudget = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** Whether a gap threshold is a share from 0 to 1. */
export const isHoldoutMaxGap = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

/** The budget a suite has: its own, else the project's, else the default. */
export const budgetOf = (own: number | undefined, project: number | undefined): number =>
  own ?? project ?? DEFAULT_HOLDOUT_BUDGET;

/** The threshold a suite has: its own, else the project's, else the default. */
export const maxGapOf = (own: number | undefined, project: number | undefined): number =>
  own ?? project ?? DEFAULT_HOLDOUT_MAX_GAP;

/** Queries still left of a budget after `used`; never below 0. */
export const queriesLeftOf = (budget: number, used: number): number => Math.max(0, budget - used);
