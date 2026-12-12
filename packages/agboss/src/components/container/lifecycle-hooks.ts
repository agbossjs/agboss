/**
 * The names of the lifecycle hooks the container calls (#261, #1324) — the one list every rule that
 * must tell a hook from any other method reads (the lint rule `agboss/no-component-state`, the
 * `agboss check` statelessness check, the observer rules, the bounded store calls). `onReady` and
 * `onBeforeDestroy` are the 0.1.1 names of `onStart` and `onStop`; the container calls both pairs,
 * so both are hooks. No imports: the lint entry loads this module.
 */
export const LIFECYCLE_HOOKS = [
  "onInit",
  "onStart",
  "onReady",
  "onStop",
  "onBeforeDestroy",
  "onDestroy",
] as const;

/** One lifecycle hook's name. */
export type LifecycleHookName = (typeof LIFECYCLE_HOOKS)[number];
