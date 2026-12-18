import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import { shownLimit } from "../../../graph/count-limit.js";
import { Ttl, days } from "../../../units/index.js";
import type { AnalysisContext } from "./context.js";

/**
 * `[limits.history-ttl-required]` (#1318): `@Workflow({ historyTtl })` is set — the framework keeps no
 * history of a workflow it was not told to keep, and a default would choose how long for the application.
 *
 * `[limits.history-ttl-invalid]` (#1318): it is a duration above 0, `Ttl.Forever` or `Ttl.None`. A value that is none of them — `NaN`, a negative number, `0`, a word — would sweep
 * every history row at once or never, so assembly refuses it. A profile's value is checked when the
 * profile is loaded; this is the one the decorator declares.
 */
export function historyTtlRules(context: AnalysisContext): readonly RuleViolation[] {
  const { name } = context.workflow;
  // read as written: a JS caller or a profile may leave it out or give anything
  const historyTtl: unknown = context.workflow.historyTtl;
  if (historyTtl === undefined) {
    const message =
      `${name} sets no historyTtl — @Workflow({ runTtl: days(7), historyTtl: days(90) }) keeps the history of its finished ` +
      "executions for 90 days; Ttl.Forever keeps it for ever and Ttl.None keeps none";
    return [violation("limits.history-ttl-required", message, [name])];
  }
  if (historyTtl === Ttl.Forever || historyTtl === Ttl.None) return [];
  if (typeof historyTtl === "number" && historyTtl > 0 && historyTtl < Number.POSITIVE_INFINITY)
    return [];
  const message =
    `${name} has historyTtl: ${shownLimit(historyTtl)}, not a duration above 0, Ttl.Forever or Ttl.None — ` +
    "@Workflow({ runTtl: days(7), historyTtl: days(90) }) keeps the history of its finished executions for 90 days";
  return [violation("limits.history-ttl-invalid", message, [name])];
}
