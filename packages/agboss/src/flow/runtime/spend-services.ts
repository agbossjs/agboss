import type { UsageRecord } from "../../finops/usage.js";
import type { FrameServices } from "../context/frame-services.js";
import type { RuntimeNode } from "./graph-model.js";
import { countedNamedSpend, countedServiceSpend, type ExecutionLimits } from "./limits.js";

/** Where the spend of the step `node` goes: counted at once, and kept in `spent` with its visit. */
export const spendServicesOf = (
  limits: ExecutionLimits,
  node: RuntimeNode,
  path: readonly string[],
  spent: UsageRecord[],
): Required<Pick<FrameServices, "reportUsage" | "reportNamedUsage" | "tally">> => ({
  reportUsage: (record) => {
    spent.push(countedServiceSpend(limits, node, path, record));
  },
  reportNamedUsage: (record) => {
    spent.push(countedNamedSpend(limits, node, path, record));
  },
  tally: (record, isLate) => countedServiceSpend(limits, node, path, record, isLate),
});
