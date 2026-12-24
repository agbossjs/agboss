import type { ChildPlacement } from "../flow/child-placement.js";
import type { ExecutionRecordStatus } from "./execution-record-status.js";

/** One queued child execution, as the queue keeps it (#333 PR 2). */
export interface QueuedChildExecution {
  /** The tenant of its tree. */
  readonly tenantId: string;
  /** The child's own execution id. */
  readonly executionId: string;
  /** The root of its tree. */
  readonly rootExecutionId: string;
  /** The execution that launched it. */
  readonly parentExecutionId: string;
  /** The application's workflow whose tree it is (its root's): how a worker finds the child's graph. */
  readonly rootWorkflow: string;
  /** The child workflow's `name`. */
  readonly workflow: string;
  /** Its level in the tree, from 2: the deepest are claimed first. */
  readonly depth: number;
  /** `Queued` → `Running` (claimed) → `Paused` (waiting for an answer) or `Answered` / `Failed`. */
  readonly status: ExecutionRecordStatus;
  /** What the worker runs it with (framework data, JSON): its first state, thread and parents. */
  readonly run: string;
  /** When its parent queued it (the framework's clock). */
  readonly queuedAt: Date;
  /** The instance that claimed it (`applicationContext.instanceId`). */
  readonly instanceId?: string | undefined;
  /** When it was claimed. */
  readonly claimedAt?: Date | undefined;
  /** When it ended. */
  readonly endedAt?: Date | undefined;
  /** A failed child's error (framework data, JSON: the names, codes and messages of its chain). */
  readonly failure?: string | undefined;
  /** Where it runs (#1286); absent = any worker claims it. An `IsolatedWorker` row is never claimed by the general workers. */
  readonly placement?: ChildPlacement | undefined;
  /**
   * The instance that must not claim it (#1286, `OtherWorker`): the one that queued it. A claim by this
   * instance skips the row; kept across a requeue.
   */
  readonly excludeInstanceId?: string | undefined;
  /**
   * The build that queued it (#1465, ADR-0043): its `buildId`, the hash of its resume snapshot, its rank, and where the
   * child was launched from — `entryKey`, `"${rootWorkflow}:${parentWorkflow}:${launchingNode}"`. A claim by another build
   * takes the row only when it may continue it (`ChildClaimEligibility`). Absent on a row queued by an instance that
   * has no build (a store of its own written before the build store): it is claimed as before.
   */
  readonly buildId?: string | undefined;
  readonly snapshotHash?: string | undefined;
  readonly buildSequence?: number | undefined;
  readonly entryKey?: string | undefined;
  /** The tenant's weight in a `TenantWeighted` claim (#1616): its `TenantContext.weight` when queued; absent = `1`. */
  readonly tenantWeight?: number | undefined;
  /**
   * Whether the claimed row only waits for its own remote children (#1616, `markWaitingForChildren`): it is then not at work and takes no
   * place under `maxConcurrentPerTenant`. Set by the worker that moves it, cleared by every claim, requeue and end.
   */
  readonly isWaiting?: boolean | undefined;
  /** The lease token of the row's last mark (#1616), kept while the row lives: a call under a lower one changes nothing. */
  readonly waitingToken?: number | undefined;
  /** What the fair claim charged the row's tenant (#1616), kept while the row is claimed: given back when the claim is put back. */
  readonly fairCharge?: number | undefined;
}
