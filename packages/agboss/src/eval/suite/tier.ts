import type { EvalCase } from "./cases.js";

/**
 * The tier of a case (#864, #863): `core` cases run in every gate — the fast pull-request one included —
 * and `full` ones only in the wider runs (`agboss eval run --tier full`). A case that says nothing is `core`:
 * moving one down is a change of its protected surface (#1466), so a failing case cannot be hidden by it.
 */
export enum EvalTier {
  Core = "core",
  Full = "full",
}

const TIERS: ReadonlySet<unknown> = new Set(Object.values(EvalTier));

/** Whether a value is a tier (a JS caller may give anything). */
export const isEvalTier = (value: unknown): value is EvalTier => TIERS.has(value);

/** The tier a case has: its own, else `core`. */
export const tierOf = (written: EvalCase): EvalTier => written.tier ?? EvalTier.Core;
