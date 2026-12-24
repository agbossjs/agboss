import type { FaultRun } from "../facts.js";
import { StoreHoldPoint } from "../../holds/store-points.js";
import { FaultInvariant, violation, type FaultViolation } from "./violations.js";

/**
 * No hold of the framework's (#1458 AC4), on the store's own history: the pods of a run are one build,
 * so nothing they restore is unfit, whatever fault was injected. A hold asked is a violation even when
 * its answer never came — its pod may have died after the row was written.
 */
export const noFrameworkHoldViolations = (run: FaultRun): FaultViolation[] =>
  run.history.operations
    .filter(({ invoke }) => invoke.operation === StoreHoldPoint.LeaseRaiseFrameworkHold)
    .map(({ invoke }) =>
      violation(
        FaultInvariant.NoFrameworkHold,
        `tree ${String(invoke.key)} was held by the framework (${invoke.process}): ${reasonOf(invoke.input)}`,
      ),
    );

const reasonOf = (input: unknown): string =>
  String((input as { readonly reason?: unknown } | undefined)?.reason);
