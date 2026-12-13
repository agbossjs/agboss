import { CHILD_CLAIM_TIMEOUT } from "../flow/child-placement.js";
import type { ChildPlacement } from "../flow/child-placement.js";
import type { Milliseconds } from "../units/index.js";
import type { SoftLimitOptions } from "./soft-limits.js";
import type { ApplicationOptions, IsolatedWorkerOptions } from "./application.js";

/** `childClaimTimeout`, the default placement of the children and the fork entry of an `IsolatedWorker` (#1286), as the assembled application keeps them. */
export interface ChildFields {
  /** `@Application({ executionLimits: { childClaimTimeout } })` (#1286, D9): how long an `OtherWorker` child waits to be claimed. */
  readonly childClaimTimeout: Milliseconds;
  /** `@Application({ defaults: { workflows: { placement } } })` (#1286); absent = `CurrentProcess`. */
  readonly childPlacement?: ChildPlacement;
  /** `@Application({ isolatedWorker })` (#1286b): where a forked process of an `IsolatedWorker` child starts. */
  readonly isolatedWorker?: IsolatedWorkerOptions;
  /** `@Application({ defaults: { softLimits } })` (#1550); absent = none. */
  readonly softLimits?: SoftLimitOptions;
}

/** The fields of `ChildFields` of `options`. */
export function childFieldsOf(options: ApplicationOptions): ChildFields {
  const placement = options.defaults?.workflows?.placement;
  return {
    childClaimTimeout: options.executionLimits?.childClaimTimeout ?? CHILD_CLAIM_TIMEOUT,
    ...(placement === undefined ? {} : { childPlacement: placement }),
    ...(options.defaults?.softLimits === undefined
      ? {}
      : { softLimits: options.defaults.softLimits }),
    ...(options.isolatedWorker === undefined ? {} : { isolatedWorker: options.isolatedWorker }),
  };
}
