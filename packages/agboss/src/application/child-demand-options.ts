import { StoreError, StoreErrorKind } from "../core/error-families/store-errors.js";

/** Defaults for paged off-database child demand scans (#786). */
export const DEFAULT_CHILD_DEMAND_PAGE_SIZE = 200;
export const MAX_CHILD_DEMAND_PAGE_SIZE = 1_000;
export const DEFAULT_CHILD_DEMAND_MAX_ROOTS = 2_000;
export const DEFAULT_CHILD_DEMAND_MAX_RUNNING_IDS_PER_PAGE = 1_000;

/** Paging options for `clusterDemandOf` when scanning an off-database child queue (#786). */
export interface ChildDemandPagingOptions {
  readonly childDemandPageSize?: number | undefined;
  readonly childDemandMaxRoots?: number | undefined;
  readonly childDemandMaxRunningIdsPerPage?: number | undefined;
}

/** Validated paging bounds. */
export interface ChildDemandBounds {
  readonly pageSize: number;
  readonly maxRoots: number;
  readonly maxRunningIds: number;
}

/** A store that cannot count is refused by the name of what it lacks. */
export const cannotCount = (method: string): StoreError =>
  StoreError.of(StoreErrorKind.DeploymentUnsupported, {
    message:
      `the wake demand needs ${method}, which the configured store does not implement: ` +
      "upgrade the store package, and keep minReplicaCount at 1 until then",
  });

/** `count` bound to its store, or the refusal. */
export const requiredOf = <TArgs extends unknown[], TCount>(
  method: string,
  count: ((...args: TArgs) => Promise<TCount>) | undefined,
): ((...args: TArgs) => Promise<TCount>) => {
  if (count === undefined) throw cannotCount(method);
  return count;
};

const checkBound = (value: number, name: string, max?: number): number => {
  if (Number.isInteger(value) && value >= 1 && (max === undefined || value <= max)) return value;
  const range = max === undefined ? ">= 1" : `between 1 and ${String(max)}`;
  throw new RangeError(`${name} must be an integer ${range}, got ${String(value)}`);
};

export const resolvedChildDemandPaging = (
  options: ChildDemandPagingOptions,
): ChildDemandBounds => ({
  pageSize: checkBound(
    options.childDemandPageSize ?? DEFAULT_CHILD_DEMAND_PAGE_SIZE,
    "childDemandPageSize",
    MAX_CHILD_DEMAND_PAGE_SIZE,
  ),
  maxRoots: checkBound(
    options.childDemandMaxRoots ?? DEFAULT_CHILD_DEMAND_MAX_ROOTS,
    "childDemandMaxRoots",
  ),
  maxRunningIds: checkBound(
    options.childDemandMaxRunningIdsPerPage ?? DEFAULT_CHILD_DEMAND_MAX_RUNNING_IDS_PER_PAGE,
    "childDemandMaxRunningIdsPerPage",
  ),
});
