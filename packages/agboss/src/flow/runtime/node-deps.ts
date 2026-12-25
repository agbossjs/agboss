import { systemClock } from "../../infrastructure/clock.js";
import type { Milliseconds } from "../../units/index.js";
import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import type { BudgetMeter } from "../../budgets/execution-budgets.js";
import type { Class } from "../../components/injection.js";
import type { GraphDeps } from "../../graph/deps.js";
import { modelReadingMaskOf, type ModelReadingMask } from "../../pii/model-boundary.js";
import type { PiiRuntime } from "../../pii/runtime.js";
import type { ExecutionStateType } from "./state.js";
import { contextsOutsideExecution } from "../context/runtime-contexts.js";
import type { BranchDeps } from "./launch/branch-runner.js";
import type { JoinDeps } from "./launch/join-node.js";
import { LaunchRegistry } from "./launch/launch-registry.js";
import type { VisitDeps, LateWriteSource } from "./visit.js";
import { joinKeysOf, workflowIdentityOf } from "./workflow-keys.js";
import type { TreeSlotRegistry } from "./launch/launch-registry.js";

/** A model arbiter reads an agent's answer as that agent's model does (#708). */
const arbiterReadingOf =
  (pii: PiiRuntime) =>
  (agent: string, state: ExecutionStateType): ModelReadingMask | undefined =>
    modelReadingMaskOf(
      // by the agent's node, never the copy's id (`…#2`): `policiesOf` takes either
      pii
        .policiesOf(agent)
        .withValues(pii.contextValuesOf(state.contexts))
        .withFieldKey(state.piiKey),
      state.piiTokens,
    );

/** What a launch's branches and join share in one pass: its registry, arbiters and stores. */
function launchDepsOf(
  deps: GraphDeps<string>,
  visitDeps: VisitDeps,
  checkpointer: BaseCheckpointSaver | undefined,
): BranchDeps & JoinDeps {
  return {
    ...visitDeps,
    registry: new LaunchRegistry(),
    container: deps.container,
    ...(deps.stepEntries === undefined ? {} : { stepEntries: deps.stepEntries }),
    // a quorum's arbiters (#279): code ones from the container, model ones on their model
    arbiters: {
      instanceOf: (arbiter: Class): unknown => deps.container.get(arbiter),
      ...(deps.arbiterModelFor === undefined ? {} : { modelOf: deps.arbiterModelFor }),
      ...(deps.pii === undefined ? {} : { readingOf: arbiterReadingOf(deps.pii) }),
      codeBound: {
        timeout: deps.config.defaults.actions?.timeout as Milliseconds | undefined,
        clock: deps.clock,
      },
    },
    ...(checkpointer === undefined ? {} : { checkpointer }),
    ...(deps.pause === undefined ? {} : { pauses: deps.pause }),
    ...(deps.branchErrors === undefined ? {} : { branchErrors: deps.branchErrors }),
    ...(deps.branchScheduler === undefined ? {} : { scheduler: deps.branchScheduler }),
    ...(deps.childDepsOf === undefined ? {} : { childDepsOf: deps.childDepsOf }),
  };
}

/** Where a missing required input is asked (#1571): the workflow's `ask` policy over the application's pause seam; none when off. */
function missingInputOf(deps: GraphDeps<string>): Pick<VisitDeps, "missingInput"> {
  const policy = deps.askMissingInput;
  if (policy?.enabled !== true || deps.pause === undefined || deps.targetOf === undefined)
    return {};
  return {
    missingInput: {
      policy,
      pause: deps.pause,
      targetOf: deps.targetOf,
      clock: deps.businessClock ?? deps.clock ?? systemClock,
      timer: deps.clock,
      log: deps.log,
      observer: deps.observer,
    },
  };
}

/** A graph's visit deps and its launches' deps (#263: built once per compiled graph, children too). */
export interface NodeDeps {
  readonly visitDeps: VisitDeps;
  readonly launchDeps: BranchDeps & JoinDeps;
}

/** What every visit and every launch of the graph runs with. */
export function nodeDepsOf(
  deps: GraphDeps<string>,
  run: { readonly budgets: BudgetMeter; readonly slots: TreeSlotRegistry },
  checkpointer: BaseCheckpointSaver | undefined,
  lateWrite?: LateWriteSource,
): NodeDeps {
  const keys = joinKeysOf(deps);
  const workflow = workflowIdentityOf(deps);
  const visitDeps = {
    limits: { maxSteps: deps.maxSteps, budgets: run.budgets },
    workflow,
    components: keys.components,
    contexts: deps.contexts ?? contextsOutsideExecution(workflow),
    provenance: deps.graph.provenance,
    graph: deps.graph,
    observer: deps.observer,
    // the trees' slots of the pass (#264): shared by the graph, its children and its recursion
    slots: run.slots,
    compensation: deps.compensation,
    container: deps.container,
    ...(deps.stepEntries === undefined ? {} : { stepEntries: deps.stepEntries }),
    ...(deps.childDepsOf === undefined ? {} : { childDepsOf: deps.childDepsOf }),
    ...missingInputOf(deps),
    ...(deps.pii === undefined ? {} : { pii: deps.pii }),
    ...(lateWrite === undefined ? {} : { lateWrite }),
  };
  const launchDeps = launchDepsOf(deps, visitDeps, checkpointer);
  return { visitDeps, launchDeps };
}
