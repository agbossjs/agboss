import { ComponentKind } from "../../flow/runtime/records.js";
import { InterruptKind, interruptOf, type InterruptRequest } from "../interrupt-requests.js";
import { InterruptMode } from "../interrupt-types.js";
import type { ExecutionLeases, HeldExecutionLease, LeaseTake } from "../execution-leases.js";
import type { Class } from "../../components/injection.js";
import { ExecutionCancelledError } from "../../core/errors.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../../app/lease-stopped.js";
import type { GraphDeps } from "../../graph/deps.js";
import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../infrastructure/child-execution-queue.repository.js";
import type { Clock } from "../../infrastructure/clock.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { ExecutionTreeRepository } from "../../infrastructure/execution-tree.repository.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import { LeaseTakeoverReason } from "../../infrastructure/execution-audit-log.repository.js";
import type { BuiltApp } from "../create-app.js";
import type { RuntimePiiPolicy } from "../../pii/runtime-policy.js";
import { inChainOf } from "../pii-chain.js";

const WATCH_EVERY: Milliseconds = seconds(10);

/** Whether `current` is still the same `Running` claim as `row`. */
export const isSameRunningClaim = (
  current: QueuedChildExecution | undefined,
  row: QueuedChildExecution,
): current is QueuedChildExecution =>
  current?.status === ExecutionRecordStatus.Running &&
  current.claimedAt !== undefined &&
  current.claimedAt.getTime() === row.claimedAt?.getTime();

/**
 * The take of a remote child's own lease (#501): a reclaim takes over a child a worker was running.
 * Over (#520) once the queue row is no longer the claim `row` names — ended, paused, claimed again
 * or removed with its tree: no lease is taken for it, no takeover recorded.
 */
export const childTakeOf = (
  queue: Pick<ChildExecutionQueueRepository, "findByTenantIdAndExecutionId">,
  row: QueuedChildExecution,
  isReclaim: boolean,
): LeaseTake => ({
  reason: LeaseTakeoverReason.RemoteChild,
  isTakeover: isReclaim,
  rootExecutionId: row.rootExecutionId,
  isOver: async () =>
    !isSameRunningClaim(
      await queue.findByTenantIdAndExecutionId(row.tenantId, row.executionId),
      row,
    ),
});

/** Why a child stops: its tree's stop (nothing undone), else its tree's cancel or end. */
const interruptedChildOf = (request: InterruptRequest | undefined): ExecutionCancelledError =>
  request?.kind === InterruptKind.Stop
    ? new ExecutionStoppedError({ message: "the child's tree was stopped" })
    : new ExecutionCancelledError({ message: "the child's tree was cancelled or ended" });

/**
 * The child's tree is paused from outside (#1341c), read from the root's lease row — the database is
 * the authority (D6): `Immediate` aborts the child at once (`true`: the watch is over), `AfterStep`
 * lets its step in flight finish and starts none. `false` when the tree is not paused or the store
 * does not answer (asked again at the next look: a read that fails never parks a child).
 */
async function parkedByTree(
  leases: Pick<ExecutionLeases, "pauseOf"> | undefined,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  stop: AbortController,
  lease: Pick<HeldExecutionLease, "stopAfterStep"> | undefined,
): Promise<boolean> {
  const marks = await leases?.pauseOf(tree).catch(() => undefined);
  const parked = new ExecutionPausedError({ message: "the child's tree was paused" });
  // the framework's hold (#1458, #1763) freezes the whole tree at once, as an `Immediate` pause does
  if (marks?.pause === undefined) {
    if (marks?.hold !== undefined) stop.abort(parked);
    return marks?.hold !== undefined;
  }
  if (marks.pause.mode === InterruptMode.Immediate || lease === undefined) {
    stop.abort(parked);
    return true;
  }
  lease.stopAfterStep(parked);
  return false;
}

/**
 * Every 10 s while the child runs: its tree cancelled or ended stops it, its tree paused from
 * outside (#1341c) parks it — `Immediate` aborts its step at once, `AfterStep` lets the step in
 * flight finish and starts none. A parked child leaves its row `Running` and its lease released:
 * the parent, once unpaused, waits for it again and a live worker takes it from its last checkpoint.
 */
export async function watchRunningChild(
  parts: {
    readonly clock: Clock;
    readonly queue: ChildExecutionQueueRepository;
    readonly trees: ExecutionTreeRepository;
    readonly leases?: Pick<ExecutionLeases, "pauseOf"> | undefined;
  },
  row: QueuedChildExecution,
  stop: AbortController,
  lease?: Pick<HeldExecutionLease, "stopAfterStep">,
): Promise<void> {
  const { tenantId, executionId, rootExecutionId } = row;
  const tree = { tenantId, rootExecutionId };
  for (;;) {
    await parts.clock.sleep(WATCH_EVERY, stop.signal);
    if (stop.signal.aborted) return;
    const still = await parts.queue
      .findByTenantIdAndExecutionId(tenantId, executionId)
      .catch(() => row);
    const request = await interruptOf(parts.trees, tree);
    if (still !== undefined && request === undefined) {
      if (await parkedByTree(parts.leases, tree, stop, lease)) return;
      continue;
    }
    const error = interruptedChildOf(request);
    // an `AfterStep` stop (#1341b): the step in flight finishes, none starts; an escalation aborts
    if (request?.mode === InterruptMode.AfterStep && lease !== undefined)
      lease.stopAfterStep(error);
    else {
      stop.abort(error);
      return;
    }
  }
}

/**
 * Every workflow an instance can run a queued child of (#333 PR 2): the application's workflows
 * and, at any depth, the children they launch — each by its `name`, with its deps (the same an
 * in-process child runs on) and the application workflow of its tree.
 */
export interface ChildRegistry {
  /** The application's workflow by name: a tree's root. */
  readonly rootOf: (name: string) => BuiltApp | undefined;
  /** A workflow's deps by name. */
  readonly depsOf: (name: string) => GraphDeps<string> | undefined;
  /** The `@Workflow` class of a workflow name. */
  readonly workflowOf: (name: string) => Class | undefined;
  /** The class of a node of a workflow, by its id (`critic-agent#2` → `critic-agent`). */
  readonly componentOf: (workflow: string, nodeId: string) => Class | undefined;
  /**
   * The PII policies of the application by their `@PiiPolicy` names (#1150): what a queued child
   * inherits; a name no workflow of this application lists throws `UnknownPiiPolicyError`.
   */
  readonly piiPoliciesNamed: (names: readonly string[]) => readonly RuntimePiiPolicy[];
  /**
   * A queued child's own deps under the policies its launch names (#1150), its own children chained
   * in turn; a name this application does not know throws `UnknownPiiPolicyError`.
   */
  readonly chainedDepsOf: (
    child: GraphDeps<string>,
    piiPolicies: readonly string[],
  ) => GraphDeps<string>;
}

/** A queued child names a PII policy this instance's application does not have (#1150). */
export class UnknownPiiPolicyError extends Error {
  override name = "UnknownPiiPolicyError";
}

/** A copy's node id without its copy number. */
const baseNodeId = (nodeId: string): string => nodeId.split("#")[0] ?? nodeId;

export function childRegistryOf(workflows: readonly BuiltApp[]): ChildRegistry {
  const byName = new Map<string, GraphDeps<string>>();
  const visit = (deps: GraphDeps<string>): void => {
    if (byName.has(deps.config.name)) return;
    byName.set(deps.config.name, deps);
    for (const node of deps.graph.nodes.values()) {
      if (node.kind !== ComponentKind.Workflow || node.component === deps.graph.type) continue;
      const child = deps.childDepsOf?.(node.component);
      if (child !== undefined) visit(child);
    }
  };
  // each workflow's own deps first (#1150): a child found below a parent is chained by that parent
  for (const workflow of workflows) byName.set(workflow.deps.config.name, workflow.deps);
  for (const workflow of workflows) {
    for (const node of workflow.deps.graph.nodes.values()) {
      if (node.kind !== ComponentKind.Workflow || node.component === workflow.deps.graph.type)
        continue;
      const child = workflow.deps.childDepsOf?.(node.component);
      if (child !== undefined) visit(child);
    }
  }
  const roots = new Map(workflows.map((workflow) => [workflow.deps.config.name, workflow]));
  const piiPoliciesNamed = (names: readonly string[]): readonly RuntimePiiPolicy[] =>
    names.map((name) => {
      for (const deps of byName.values()) {
        const policy = deps.pii?.declared.policyNamed(name);
        if (policy !== undefined) return policy;
      }
      throw new UnknownPiiPolicyError(
        `the PII policy ${name} of a queued child's chain is not a policy of this application: the child is not run unmasked`,
      );
    });
  return {
    rootOf: (name) => roots.get(name),
    depsOf: (name) => byName.get(name),
    workflowOf: (name) => byName.get(name)?.graph.type,
    componentOf: (workflow, nodeId) =>
      byName.get(workflow)?.graph.nodes.get(baseNodeId(nodeId))?.component,
    piiPoliciesNamed,
    chainedDepsOf: (child, names) =>
      inChainOf(child, piiPoliciesNamed(names), (workflow) =>
        [...byName.values()].find((deps) => deps.graph.type === workflow),
      ),
  };
}
