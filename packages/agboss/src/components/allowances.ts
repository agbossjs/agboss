import { ConfigError } from "../core/error-families/config-errors.js";
import type { Class } from "./injection.js";

/**
 * The narrow escape hatches of the language checks (#1453 decisions 31 & 57, #1459, #1460): a
 * class decorator with one grammar — `{ reason: string }`, never empty — and one list of what a class
 * has allowed, `allowancesOf(cls)`. `agboss describe` and `--json` print the list and `configHash`
 * covers it, so an allowance is a reviewed fact of the build, never a comment.
 *
 * - `@AllowAmbientEffects({ reason })` (#1459) — the component or a helper it reaches uses an
 *   ambient global or a runtime import the effect check reports (`fetch`, `process.env`, a
 *   third-party package). It does not exempt a `@Tool`, `@Action` or `@Injectable` from declaring
 *   its `effect`.
 * - `@AllowInProcessState({ reason })` is #1460's: it records through the same list.
 */

/** What a class has allowed. */
export type AllowanceKind = "ambient-effects" | "in-process-state";

/** One allowance: its kind and the reason given. */
export interface Allowance {
  readonly kind: AllowanceKind;
  readonly reason: string;
}

/** What every allowance decorator takes: a non-empty reason. */
export interface AllowanceOptions {
  readonly reason: string;
}

const allowances = new WeakMap<Class, Allowance[]>();

/** Records an allowance of `kind` on a class: the reason is not empty. */
export function recordAllowance(cls: Class, kind: AllowanceKind, options: AllowanceOptions): void {
  const { reason } = options as { readonly reason?: unknown };
  if (typeof reason !== "string" || reason.trim() === "")
    throw new ConfigError.Option({
      message: `${cls.name}: an allowance (${kind}) needs a reason — say why the check's rule does not apply here`,
    });
  allowances.set(cls, [...(allowances.get(cls) ?? []), { kind, reason }]);
}

/** What a class allowed, in the order decorated; none for a class that allowed nothing. */
export const allowancesOf = (cls: Class): readonly Allowance[] => allowances.get(cls) ?? [];

/**
 * The component (or the helper modules it reaches) may use an ambient global or a runtime import
 * the effect check reports. Narrow by design: it does not declare the class's `effect`.
 */
export function AllowAmbientEffects(options: AllowanceOptions) {
  return <C extends Class>(value: C): C => {
    recordAllowance(value, "ambient-effects", options);
    return value;
  };
}
