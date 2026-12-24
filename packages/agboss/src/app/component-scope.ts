import { AsyncLocalStorage } from "node:async_hooks";
import { StepLocal } from "../core/step-local.js";
import type { DryRunScope } from "./dry-run-scope.js";

/**
 * Whose code runs now (#1459, #1759, ADR-0041): the component whose rule the effect guard holds the calls to, the
 * `Idempotency` callback it is in, and the dry run around both. The rule of a component covers its own code and the services
 * it calls. What the framework does for it — a store call, a line of the log — leaves the rule at the handle of that store
 * or log, and a callback the component wrote goes back in. A module of its own, importing nothing of the guard: the stores
 * and the log are loaded before it.
 */

/** The class of a step a guarded component declared. */
export type GuardedEffect = "read-only" | "idempotent" | "at-least-once" | undefined;

export interface ComponentScope {
  readonly name: string;
  readonly effect: GuardedEffect;
}

/** Where inside an `Idempotency` call the code is. */
export type EffectScopeKind =
  "run-once" | "send" | "reconcile" | "is-definite-failure" | "fenced" | "poll";

export interface EffectScope {
  readonly kind: EffectScopeKind;
  readonly name: string;
  externalWrites: number;
  isClosed: boolean;
}

/** The component the code is in; read by `effect-guard.ts` alone. */
export const components = new StepLocal<ComponentScope | undefined>();
/** The `Idempotency` callback the code is in; read by `effect-guard.ts` alone. */
export const scopes = new StepLocal<EffectScope | undefined>();
/** The dry run the code is in; `dry-run-scope.ts` reads and enters it. */
export const dryRuns = new AsyncLocalStorage<DryRunScope | undefined>();

/** `work` as the body of the step `name`, declared `effect`. */
export const inComponent = <T>(name: string, effect: GuardedEffect, work: () => T): T =>
  components.run({ name, effect }, () => scopes.run(undefined, work));

/** `work` outside any component: a branch or a child launched from inside one is not in it. */
export const outsideComponent = <T>(work: () => T): T =>
  components.run(undefined, () => scopes.run(undefined, work));

/** `work` as a callback of the component that makes the call now: a store runs it, the component wrote it. */
export const asThisComponent = <T>(work: () => T): (() => T) => {
  const component = components.getStore();
  return () => components.run(component, work);
};

/** `work` as a line of the log: outside any component and any dry run, a line is no effect of the step. */
export const asLogLine = <T>(work: () => T): T =>
  dryRuns.run(undefined, () => outsideComponent(work));
