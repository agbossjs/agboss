import { violation, type RuleViolation } from "../graph/rule-error.js";
import type { ApplicationOptions } from "./application.js";

/** `@Application({ recovery })` (#1616): how executions whose process died are taken over. */
export interface ApplicationRecoveryOptions {
  /**
   * After how many takeovers without progress an execution is held (`HoldReason.TakeoverLimit`) instead of started again: a step that kills
   * its process each time, or blocks it past its lease, would else run without end. A whole number from 1, default `3`; `false`: no limit.
   * Only a holder that died or hung counts: never an orderly stop, a drain, a deployment that stops its instances in order or `app.pause`,
   * and no takeover of an execution that only waits. Any finished step, branch or model turn begins the count anew; so does `app.liftHold`.
   */
  readonly maxTakeovers?: number | false;
}

/** The default of `maxTakeovers`. */
const MAX_TAKEOVERS = 3;

/** The limit of the application; `undefined`: none. */
export function maxTakeoversOf(options: ApplicationOptions): number | undefined {
  const limit = options.recovery?.maxTakeovers ?? MAX_TAKEOVERS;
  return limit === false ? undefined : limit;
}

export function recoveryViolations(options: ApplicationOptions): RuleViolation[] {
  const limit = options.recovery?.maxTakeovers;
  if (limit === undefined || limit === false) return [];
  if (Number.isInteger(limit) && limit >= 1) return [];
  const message =
    `its recovery.maxTakeovers is ${String(limit)}, not a whole number from 1 or false — ` +
    "@Application({ recovery: { maxTakeovers: 3 } }) holds an execution at its third takeover without progress";
  return [violation("limits.max-takeovers-invalid", message, [options.name])];
}
