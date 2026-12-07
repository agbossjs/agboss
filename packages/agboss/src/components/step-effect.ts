/**
 * What a repeat of a step does (#1459, decisions 31 & 41 of #1453): the one statement every `@Tool`
 * and `@Action` makes through its `effect` option. The program says it, `agboss check` verifies it
 * against what the class reaches through `deps`; a class that says nothing is a language error.
 *
 * - `"read-only"` — the step changes nothing outside the run;
 * - `"idempotent"` — every write it makes goes through `Idempotency` (or a mesh `@A2AAgent`), so a
 *   takeover or a timeout that runs the step again does not repeat the effect;
 * - `"at-least-once"` — the step may repeat after a takeover or a timeout, and its author accepts
 *   that in the declaration, with a `reason` `agboss describe` prints.
 */

/** The three classes of a step's effect. */
export type StepEffectClass = "read-only" | "idempotent" | "at-least-once";

/** The statement as the options of `@Tool` and `@Action` carry it: `effect`, and `reason` for `"at-least-once"` only. */
export type StepEffectOptions =
  | {
      readonly effect: "read-only" | "idempotent";
      readonly reason?: never;
    }
  | {
      readonly effect: "at-least-once";
      /** Why a repeat is acceptable (`"a duplicate notice is acceptable"`): printed by `agboss describe`; not empty. */
      readonly reason: string;
    };

/** The statement as the decorators record it (a JS caller may leave it out: `agboss check` says so). */
export interface RecordedStepEffect {
  readonly effect?: StepEffectClass;
  readonly reason?: string;
}
