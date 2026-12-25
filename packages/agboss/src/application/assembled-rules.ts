import type { RuleViolation } from "../graph/rule-error.js";
import type { AssembledWorkflow } from "../workflow.js";
import type { ApplicationOptions } from "./application.js";
import type { ApplicationAssembly } from "./assemble.js";
import { idempotencyKeyViolations } from "./assembled-keys.js";
import { carrierRuleViolations } from "./carrier-rules.js";
import type { ComponentOptions } from "../components/component-options.js";
import { historyStoreViolations } from "./history-ttl.js";
import { providersOf } from "./listed-providers.js";
import { retentionOf } from "./retention.js";
import { runTtlViolations } from "./run-ttl.js";

/**
 * The rules of an application read off its assembled workflows: a workflow's `runTtl` (#1661, falling back on the
 * application's retention), its `historyTtl` against the history store (#1318), the idempotency keys, and the A2A contracts with the files where every instance reads them
 * (#859, #1320), as the profiles leave them.
 */
export function assembledRuleViolations(
  options: ApplicationOptions,
  componentOptions: ComponentOptions,
  assembled: readonly AssembledWorkflow[],
  assembly: ApplicationAssembly,
): RuleViolation[] {
  const retention = retentionOf(options.retention);
  return [
    ...runTtlViolations(assembled, retention),
    ...historyStoreViolations(options.name, providersOf(options), {
      workflows: assembled,
      componentOptions,
      executionRecordRetention: retention.executionRecords,
    }),
    ...idempotencyKeyViolations(options, assembled, assembly.withoutIdempotencyKeys === true),
    ...carrierRuleViolations(options, componentOptions, assembly),
  ];
}
