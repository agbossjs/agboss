import type { Class } from "../components/injection.js";
import { lazyLoad, type Clock } from "../infrastructure/clock.js";
import { boundedContractOf } from "../infrastructure/contracts.js";
import { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import {
  FileRepository,
  type FileOwnerCompletion,
  type NewFile,
} from "../infrastructure/file.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { StoreOutages } from "./store-outages.js";
import { boundedStoreOf, type StoreCallGuard, type StoreCallParts } from "./store-call-bound.js";

/**
 * The bounds of one application instance's store calls (#928): its clock now, its log and its
 * counter once the instance has them — the stores are created before either exists.
 */
export class StoreBounds implements StoreCallParts {
  log: FrameworkLog | undefined;
  timedOut: StoreCallParts["timedOut"];
  /** Set for the application's own stores: a dry run (#1620) answers them from overlays. */
  routesDryRun = false;

  /** What its calls failed at lately (#1878): why a tree may have lost its holder. */
  readonly outages: StoreOutages;

  /** The application's lease store: what says whether a tree still takes a file. */
  #leases: ExecutionLeaseRepository | undefined;

  constructor(readonly clock: Clock) {
    this.outages = new StoreOutages(clock);
  }

  /** A file's save and its owner's completion look at the tree's marks once they landed (#1689, `file-save-guard.ts`); every other call is as it is. */
  readonly guardOf = (contract: Class, operation: string): StoreCallGuard | undefined => {
    const leases = this.#leases;
    if (contract !== FileRepository || leases === undefined) return undefined;
    if (operation === "save")
      return (files, [file], save) =>
        lazyLoad(import("./file-save-guard.js")).then(({ guardedSave }) =>
          guardedSave(leases, files as FileRepository, file as NewFile, save),
        );
    if (operation === "markOwnerCompleted")
      return (files, [owner], mark) =>
        lazyLoad(import("./file-save-guard.js")).then(({ guardedCompletion }) =>
          guardedCompletion(leases, files as FileRepository, owner as FileOwnerCompletion, mark),
        );
    return undefined;
  };

  /** The instance's log and counter of another bound, shared: an overlay's calls are reported alike. */
  adopt(other: StoreBounds): void {
    this.log = other.log;
    this.timedOut = other.timedOut;
  }

  /** The instance's log and counter: from now on a timeout is reported. */
  attach(log: FrameworkLog, timedOut: StoreCallParts["timedOut"]): void {
    this.log = log;
    this.timedOut = timedOut;
  }

  /** What the container stores for `instance` of `cls`: bounded when it is a store of a bounded contract. */
  readonly decorate = (cls: Class, instance: unknown): unknown => {
    const contract = boundedContractOf(cls);
    if (contract === undefined || typeof instance !== "object" || instance === null)
      return instance;
    const bounded = boundedStoreOf(contract, instance, this);
    if (bounded instanceof ExecutionLeaseRepository) this.#leases = bounded;
    return bounded;
  };
}
