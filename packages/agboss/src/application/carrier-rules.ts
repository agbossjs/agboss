import { a2aFileStoreViolations } from "../a2a/a2a-file-store-rule.js";
import { contractRuleViolations } from "../a2a/a2a-rules.js";
import type { ComponentOptions } from "../components/component-options.js";
import type { RuleViolation } from "../graph/rule-error.js";
import type { ApplicationOptions } from "./application.js";
import type { ApplicationAssembly } from "./assembly-options.js";
import { isolatedWorkerViolations } from "./isolated-worker-rules.js";

/**
 * The application rules that read what the selected profiles change of the components (#1318c): the
 * A2A contracts (an endpoint\'s ttl, an agent\'s price), the A2A files (every policy) and where the child
 * workflows run (an isolated one needs an entry). They read the
 * carrier of the components\' options, never a declaration, so what is checked is what runs.
 */
export const carrierRuleViolations = (
  options: ApplicationOptions,
  carrier: ComponentOptions,
  assembly: Pick<ApplicationAssembly, "hasVirtualWorker"> = {},
): RuleViolation[] => [
  ...contractRuleViolations(options, carrier),
  ...a2aFileStoreViolations(options, carrier),
  // an eval attempt's virtual worker runs an isolated child in place: no entry, no shared queue (#884)
  ...(assembly.hasVirtualWorker === true
    ? []
    : isolatedWorkerViolations(options, carrier.placements)),
];
