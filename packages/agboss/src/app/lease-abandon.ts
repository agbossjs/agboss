import {
  isStoreOutcomeUnknown,
  type StoreWithoutVerdict,
} from "../infrastructure/store-call-timeout.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../infrastructure/execution-tree.repository.js";
import { outsideLease } from "./lease-scope.js";

/**
 * A held lease abandoned (#928): a store call under it gave no verdict, so its holder stopped as at
 * the lease's expiry and gives nothing back — the lease expires in its store, and only then is the
 * tree taken over. The first cause stays; the hand-over runs once, whoever asks again waits for it.
 */
export class Abandonment {
  #cause: StoreWithoutVerdict | undefined;
  #done: Promise<void> | undefined;

  /** Why it was abandoned; `undefined` while it is not. */
  get cause(): StoreWithoutVerdict | undefined {
    return this.#cause;
  }

  /** At a release: says `execution.lease-abandoned` and gives `true` when it was abandoned. */
  told(log: FrameworkLog | undefined, lease: AbandonedLease): boolean {
    if (this.#cause !== undefined) tellAbandoned(log, lease, this.#cause);
    return this.#cause !== undefined;
  }

  /** Abandons with `work` once; a second call gets the same end. */
  run(cause: StoreWithoutVerdict, work: () => Promise<void>): Promise<void> {
    this.#cause ??= cause;
    this.#done ??= work();
    return this.#done;
  }
}

/** What an abandoned lease is told by: its execution, tenant and token. */
export interface AbandonedLease {
  readonly executionId: string;
  readonly tenantId: string;
  readonly token?: number | undefined;
}

/** One holder's lease: whose it is and its token. */
export interface GivenUpLease {
  /** The tree its keys are kept with: the root's, also for a child's own lease. */
  readonly tree: ExecutionTree;
  /** The execution the lease is of: the root, or the child. */
  readonly executionId: string;
  readonly token: number;
}

/**
 * Why a living holder gave its lease up: a store it could not reach, a fenced effect whose own work used its store call's time up, or the
 * orderly stop of its instance while a step still ran (#1850).
 */
export enum GivenUpWhy {
  Unreached = "unreached",
  Stopped = "stopped",
  SlowWork = "slow-work",
}

/** Writes down that a living holder gave its lease up. */
export type KeepGivenUp = (lease: GivenUpLease, why: GivenUpWhy) => Promise<void>;

const givenUpKeyOf = ({ executionId, token }: GivenUpLease): string =>
  `@agboss/lease-given-up/${executionId}/${String(token)}`;

/**
 * A holder that abandons its lease is alive, and a process that dies is not: it says so in the tree's keys, and why, so the next take
 * does not count a death (#1878), or says what used the time up. Best effort: where the tree's keys cannot be reached either, nothing is said. One key per abandoned lease, so at most one
 * per lease length and only while a store does not answer; `forgetTree` and an erasure of the tree remove them with its other keys.
 */
export const keptGivenUpIn =
  (trees: Pick<ExecutionTreeRepository, "saveIfAbsentInTree">): KeepGivenUp =>
  (lease, why) =>
    // outside the lease that is being abandoned: a write that gets no answer would else wait for this very hand-over
    outsideLease(async () => {
      await trees.saveIfAbsentInTree(lease.tree, givenUpKeyOf(lease), why);
    }).catch(() => undefined);

/** Why the holder of exactly this lease gave it up alive; `undefined`: it did not say so, or that cannot be read. */
export const whyGivenUp = (
  trees: Pick<ExecutionTreeRepository, "findByIdInTree">,
  lease: GivenUpLease,
): Promise<GivenUpWhy | undefined> =>
  trees.findByIdInTree(lease.tree, givenUpKeyOf(lease)).then(
    (value) => Object.values(GivenUpWhy).find((why) => why === value),
    () => undefined,
  );

/** What a release of an abandoned lease says: nothing was given back (`execution.lease-abandoned`). */
function tellAbandoned(
  log: FrameworkLog | undefined,
  lease: AbandonedLease,
  cause: StoreWithoutVerdict,
): void {
  const { executionId, tenantId, token } = lease;
  const why = isStoreOutcomeUnknown(cause)
    ? `${cause.store}.${cause.operation} ended with its outcome unknown (${cause.source})`
    : cause.message;
  const text = `the lease of execution ${executionId} (token ${String(token)}) was abandoned: ${why} — nothing is released, the lease expires in its store and the next take of it reconciles`;
  log?.warn("execution.lease-abandoned", text, { executionId, tenantId });
}
