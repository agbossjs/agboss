import { keyTextRuleOf } from "../core/errors.js";
import { forkRunOf } from "../run/fork-run.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import {
  definedOf,
  lazyLoad,
  unkeptExecutionIds,
  type ExecutionIds,
} from "../infrastructure/clock.js";
import {
  reservedExecutionIdsOf,
  type ReservedExecutionIds,
} from "../infrastructure/reserved-execution-ids.js";
import {
  rememberExecutionControl,
  type ExecutionControl,
  type ExecutionTreeOfThread,
  type WorkflowExecutionControl,
} from "./execution-control.js";
import type { AnyTenantApp } from "./types.js";
import type { ExecutionTreeParts } from "./execution-trees.js";
import type { AppDeps } from "./app-deps.js";

/**
 * The reserved execution id (#807, A2A design §4.1.3 step 6, internal): a transport that knows its
 * execution's id before `app.execute` returns — an A2A task's id, saved with the task when it is
 * accepted — passes it as a hidden option (a symbol: no public option, kept by a spread, like the
 * inbound mesh). `execute` keeps that id in the lease store instead of minting one
 * (`ReservedExecutionIds.keep`), so an id another execution ever had — the same task started again
 * on a resend, on another instance, after a crash, or an id a sweep fenced — is
 * `ExecutionError.DuplicateExecutionId` before anything of the run is written.
 */
const RESERVED_EXECUTION_ID: unique symbol = Symbol("agboss.reserved-execution-id");

/**
 * The execution options that run under `executionId`. The id is a key's text (#578), else a
 * `RangeError` naming the rule, never the id: a transport's bug, refused before any call.
 */
export function withReservedExecutionId<TOptions extends object>(
  options: TOptions,
  executionId: string,
): TOptions {
  const rule = keyTextRuleOf(executionId);
  if (rule !== undefined) throw new RangeError(`a reserved execution id breaks the rule "${rule}"`);
  return { ...options, [RESERVED_EXECUTION_ID]: executionId };
}

/** The execution id a transport reserved for this execution, if any. */
export const reservedExecutionIdOf = (options: object): string | undefined =>
  // only `withReservedExecutionId` sets it, to a checked text
  Reflect.get(options, RESERVED_EXECUTION_ID) as string | undefined;

/**
 * A run no recovery continues (#860, internal): a transport that answers its caller from the run
 * alone — a direct A2A message — and keeps no task to show a later pass to. An instance that takes
 * its tree over (a recovery) ends it as cancelled without a pass, as a cancel request: the caller
 * is gone, a second pass would call its models again for no one.
 */
const WITHOUT_RECOVERY: unique symbol = Symbol("agboss.without-recovery");

/**
 * What a run no recovery continues says of itself: whether it can call a model — a lost pass of one
 * that can is a call of unknown cost (#853's Unknown entry), recorded by the instance that ends it.
 */
export interface WithoutRecoveryMark {
  readonly callsModel: boolean;
}

/** The execution options of a run no recovery continues. */
export const withoutRecovery = <TOptions extends object>(
  options: TOptions,
  mark: WithoutRecoveryMark,
): TOptions => ({ ...options, [WITHOUT_RECOVERY]: { callsModel: mark.callsModel } });

/** What a transport said of a run no recovery continues; `undefined` for any other run. */
export const withoutRecoveryOf = (options: object): WithoutRecoveryMark | undefined =>
  // only `withoutRecovery` sets it, to a mark
  Reflect.get(options, WITHOUT_RECOVERY) as WithoutRecoveryMark | undefined;

/** One tree of a workflow by its id (#807), loaded on first use. */
const executionTrees = () => lazyLoad(import("./execution-trees.js"));

/** What a workflow's app does to its trees by id (#807), and the ids transports reserve for them. */
export interface TreeControl {
  /** One of its trees by its root execution id: its durable state, a cancel of it alone. */
  readonly control: WorkflowExecutionControl;
  /** The ids transports reserve for its executions, kept where minted ids are. */
  readonly reservedIds: ReservedExecutionIds;
  /** The workflow whose root waits in the durable queue under a tree's id (#1609): it is known before the thread is. */
  readonly queuedWorkflowOf: (tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
  }) => Promise<string | undefined>;
}

export const treeControlOf = (
  { idGenerator, executionLeases }: Pick<Infrastructure, "idGenerator" | "executionLeases">,
  parts: ExecutionTreeParts,
): TreeControl => ({
  control: {
    cancelExecution: async (request) => (await executionTrees()).cancelExecution(parts, request),
    executionStateOf: async (tree) => (await executionTrees()).executionStateOf(parts, tree),
  },
  reservedIds: reservedExecutionIdsOf(idGenerator, executionLeases),
  queuedWorkflowOf: async ({ tenantId, rootExecutionId }) =>
    (await parts.rootQueue.findByTenantIdAndExecutionId(tenantId, rootExecutionId))?.workflow,
});

/**
 * A new root execution's id, kept before anything of it is written (#591): the id a transport
 * reserved for it (#807: an A2A task's), else one minted now.
 */
export function runIdOf(
  call: object,
  tenantId: string,
  minted: ExecutionIds | undefined,
  reserved: ReservedExecutionIds,
): Promise<string> {
  const executionId = reservedExecutionIdOf(call);
  const { ownerId, threadId, configurable } = call as {
    readonly ownerId?: string;
    readonly threadId?: string;
    readonly configurable?: Readonly<Record<string, unknown>>;
  };
  // a thread minted after this claim is claimed again once it exists (`threadBoundTo`): the fence row is born
  // only by a claim that carries a key, and a tenant erasure finds a tree with none through `execution_ids`
  const keys = { ownerId, threadId, forkedFrom: forkRunOf(configurable)?.forkedFrom };
  return executionId === undefined
    ? (minted ?? unkeptExecutionIds).newExecutionId(tenantId, keys)
    : reserved.keep({ executionId, tenantId, ...keys });
}

/** A built workflow of an instance: its records (whose threads it has) and its trees by id. */
export interface ControlledWorkflow extends TreeControl {
  readonly deps: {
    readonly turns: Pick<AppDeps["turns"], "hasThread" | "findByTenantIdAndRunId">;
    readonly config: Pick<AppDeps["config"], "name">;
  };
}

/**
 * One tree of an instance by its root execution id (#807): handled by the workflow its thread
 * belongs to — a thread not created yet by the workflow whose queued root it is (#1609: a cancel writes the thread and the
 * record of that root, which are its workflow's), else (an execution not started) by the first, whose stores are
 * the instance's, so a request it saves is the one the execution reads when it starts. `workflows`
 * is read at each call: the instance's, as they are built. A tree asked for with no thread is looked up by its record first
 * (#1471: an id claimed with no key at all may have run since); with no record either, it is one that never started.
 */
export function instanceExecutionControlOf(
  workflows: readonly ControlledWorkflow[],
): ExecutionControl {
  const first = (): ControlledWorkflow =>
    definedOf(workflows[0], "an instance has a workflow once it is built");
  const located = async <T extends ExecutionTreeOfThread>(tree: T): Promise<T> => {
    if (tree.threadId !== undefined) return tree;
    const { turns } = first().deps;
    const record = await turns.findByTenantIdAndRunId(tree.tenantId, tree.rootExecutionId);
    return { ...tree, threadId: record?.threadId };
  };
  const ofThread = async (tenantId: string, threadId: string): Promise<TreeControl | undefined> => {
    for (const workflow of workflows) {
      const { turns, config } = workflow.deps;
      if (await turns.hasThread(config.name, tenantId, threadId)) return workflow;
    }
    return undefined;
  };
  const ofTree = async (tree: ExecutionTreeOfThread): Promise<TreeControl> => {
    const { tenantId, threadId } = tree;
    const own = threadId === undefined ? undefined : await ofThread(tenantId, threadId);
    if (own !== undefined) return own;
    // no thread, or none yet: its row in the durable queue says whose root it is
    if (workflows.length === 1) return first();
    const queued = await first().queuedWorkflowOf(tree);
    return workflows.find((workflow) => workflow.deps.config.name === queued) ?? first();
  };
  return {
    cancelExecution: async (request) => {
      const tree = await located(request);
      return (await ofTree(tree)).control.cancelExecution(tree);
    },
    executionStateOf: async (asked) => {
      const tree = await located(asked);
      return (await ofTree(tree)).control.executionStateOf(tree);
    },
    claimExecutionId: (identity) => first().reservedIds.claim(identity),
  };
}

/**
 * An instance once composed, its trees reachable by id (#807: an A2A transport's tasks) — by its app,
 * and by its infrastructure for the framework's own observers (the A2A task projection).
 */
export function withExecutionControl<
  TInstance extends { readonly app: AnyTenantApp; readonly infrastructure: object },
>(instance: TInstance, workflows: readonly ControlledWorkflow[]): TInstance {
  const control = instanceExecutionControlOf(workflows);
  rememberExecutionControl(instance.app, control);
  rememberExecutionControl(instance.infrastructure, control);
  return instance;
}
