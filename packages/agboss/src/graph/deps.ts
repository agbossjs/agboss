import type { ResolvedAskMissingInput } from "../application/hold-policy-ask.js";
import type { SteerSeam } from "./agent-loop/steer-seam.js";
import type { StartedBuild } from "../manifest/build-status.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { FingerprintKeys } from "../infrastructure/fenced-effect-key.js";
import type { FrameLease } from "../flow/context/frame.js";
import type { ExecutionObserverManager } from "../core/observer-manager.js";
import type { AgentPrompts, AgentsConfigOf } from "../config/types.js";
import type { ModelRegistry } from "../llm/registry.js";
import type { PauseSeam } from "../pause/index.js";
import type { KnowledgeSource } from "../rag/types.js";
import type { RouterEngine } from "../routers/index.js";
import type { AnyTool } from "../tools/index.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import type { LoadedRouter } from "../flow/runtime/routers.js";
import type { LaunchDecider } from "../flow/runtime/launch/launch-decider.js";
import type { ArbiterModels } from "../flow/runtime/launch/arbiter-call.js";
import type { BranchErrors } from "../flow/runtime/launch/branch-end.js";
import type { BranchScheduler } from "../flow/runtime/launch/branch-schedule.js";
import type { ArbiterClass } from "../flow/ast.js";
import type { ModelArbiterUse } from "../flow/runtime/launch/runtime-launch.js";
import type { PauseChannel, PauseTarget } from "../flow/runtime/pause.js";
import type { PiiRuntime } from "../pii/runtime.js";
import type { GuardrailRuntime } from "../guardrails/runtime.js";
import type { ToolInterceptorRuntime } from "../tool-interceptors/runtime.js";
import type { AssembledMemories } from "../memory/assembly.js";
import type { Class } from "../components/injection.js";
import type { JudgeInstance } from "../components/judge-decorators.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { Clock, ExecutionIds } from "../infrastructure/clock.js";
import type { StepSlots } from "../app/step-slots.js";
import type { StepEntries } from "../flow/runtime/step-entries.js";
import type { CompensationParts } from "../flow/runtime/compensation/registry.js";
import type { RemoteChildren } from "../flow/runtime/remote/remote-child.js";
import type { ExecutionLimitsOf } from "../flow/decorators/workflow.js";
import type { ExecutionBuildStamp } from "../run/build-stamp.js";
import type { PassWait } from "../run/pass-wait.js";

/** What the workflow's graph is built from: its analysed paths, its agents and their parts. */
export interface GraphDeps<TName extends string> {
  /** The build the instance runs (#1461): what a served model snapshot is held to; absent = nothing sealed. */
  readonly build?: StartedBuild | undefined;
  /** The instance's build, named on every root execution it starts (#1465); absent = no build record. */
  readonly buildStamp?: ExecutionBuildStamp | undefined;
  readonly config: AgentsConfigOf<TName>;
  readonly registry: ModelRegistry;
  /** Each agent's instructions (static, #270 Q51). */
  readonly prompts: AgentPrompts<TName>;
  /** Resolves a tool name from an agent's config to the tool. */
  readonly tools: (name: string) => AnyTool;
  /** The agents' `@Judge`s by judge name, created by the container (models in `registry.judges`). */
  readonly judges?: ReadonlyMap<string, JudgeInstance>;
  /** Context-mode knowledge bases per agent (knowledge bases, #88). */
  readonly knowledge?: (agent: string) => readonly KnowledgeSource[];
  /** Optional pause seam (approval of tool calls). Off by default. */
  readonly pause?: PauseSeam | undefined;
  /** Where a working calendar that fails is logged (#944): the application's log; absent on its own. */
  readonly log?: FrameworkLog | undefined;
  /** The errors of failed launch branches across this process's passes (#267 AC10). */
  readonly branchErrors?: BranchErrors;
  /** A test's schedule of launch branches (#262 S33, `TestConcurrency`); absent in production. */
  readonly branchScheduler?: BranchScheduler;
  /** Whether a person is asked for a required input that has no value (#1571): `holdPolicy`'s `ask`, resolved for this workflow; absent: the tree is held at once. */
  readonly askMissingInput?: ResolvedAskMissingInput | undefined;
  /** The pause target a tool or step names, by its name (#267, #1307): created with the app, with its channels. */
  readonly targetOf?: (targetName: string) => PauseTarget;
  /** Every pause target of the workflow, its `escalatesTo` ones too: where a reassignment may go. */
  readonly targets?: readonly PauseTarget[];
  /** The channel of a name (#1307), as a pause record names it. */
  readonly channelOf?: (channelName: string) => PauseChannel;
  /** The names of the channels of its targets (#940): the receivers of its pauses' notices. */
  readonly channelNames?: readonly string[];
  /** The PII policies at each agent's and router's model (#120); absent = none. */
  readonly pii?: PiiRuntime;
  /**
   * The application's idempotency keys (#825): what its steps' business-key fingerprints are keyed
   * by; absent = none named (a business key's fingerprint is then `IdempotencyError.SecretKeyMissing`).
   */
  readonly fingerprintKeys?: FingerprintKeys | undefined;
  /** The guardrails of each agent and model router (#120); absent = none. */
  readonly guardrails?: GuardrailRuntime;
  /** The tool interceptors of each agent's tool calls (#384); absent = none. */
  readonly toolInterceptors?: ToolInterceptorRuntime;
  /** Its memories and each reader's (#1303); absent = every reader on the workflow's window. */
  readonly memories?: AssembledMemories;
  /** The workflow's graph: its paths, analysed (`@Workflow({ flow })`). */
  readonly graph: RuntimeGraph;
  /** Steps per execution (`@Workflow({ executionLimits: { maxSteps } })`, default (agents + routers + actions + external tasks) × 3). */
  readonly maxSteps: number;
  /**
   * Each workflow's `executionLimits` as the profiles the application was assembled under leave them
   * (#1318c): the tree's concurrency cap is read here, never from a decorator. Required: a reader that
   * defaulted to the declared limits would bypass a profile's limit.
   */
  readonly executionLimitsOf: ExecutionLimitsOf;
  /** Every router of the graph with its texts loaded (part of the run's versions). */
  readonly routers: readonly LoadedRouter[];
  /** The decision engine of a router: its own model (Jev or a chat model). */
  readonly routerFor: (router: LoadedRouter) => RouterEngine;
  /** A model router's decisions before a parallel launch (#273 S23): its routes of a `chooseMany([…])`. */
  readonly launchDecisionFor?: (router: LoadedRouter) => LaunchDecider;
  /** The model arbiters with their models resolved through the cascade (part of the run's versions). */
  readonly arbiters?: readonly ModelArbiterUse[];
  /** A model arbiter's model (#279): one yes/no decision per answer; none for a code arbiter. */
  readonly arbiterModelFor?: (arbiter: ArbiterClass) => ArbiterModels | undefined;
  readonly observer?: ExecutionObserverManager;
  /**
   * The application's context levels (#261, framework wiring: `RuntimeContexts` is internal,
   * `@agboss/core/internal`); absent = a workflow run on its own (eval, replay).
   */
  readonly contexts?: RuntimeContexts;
  /**
   * The run dependencies of a child workflow of the graph (#263): every workflow of the
   * application, children included, is built once; `undefined` for a workflow run on its own.
   */
  readonly childDepsOf?: (workflow: Class) => GraphDeps<string> | undefined;
  /**
   * The application's clock (#262): tool timeouts run on it, pauses are asked and decided on it;
   * default the system's.
   */
  readonly clock?: Clock | undefined;
  /**
   * The business time (#884): what a pause is asked, answered and expires on; absent = `clock`. An
   * eval attempt pins it; in production and under `testWith` it is `clock`.
   */
  readonly businessClock?: Clock | undefined;
  /**
   * The application's execution ids (#313, #591): every execution id it mints — roots, children,
   * recursion levels — from its `IdGenerator`, kept in its lease store before use; default random,
   * kept nowhere (a workflow run on its own).
   */
  readonly executionIds?: ExecutionIds | undefined;
  /** Mints an agent run's `<system-reminder>` token (#1527) from the application's `IdGenerator`; absent: random. */
  readonly reminderTokens?: (() => string) | undefined;
  /** Where its agents read an operator's directive (#1529); absent (a unit runner): none is read. */
  readonly steering?: SteerSeam | undefined;
  /**
   * The application instance's step slots (#332, `@Application({ maxConcurrentSteps })`): one for
   * every workflow of the instance; absent = no cap.
   */
  readonly stepSlots?: StepSlots | undefined;
  /** The instance's running step bodies (#367): what its graceful stop awaits. */
  readonly stepEntries?: StepEntries | undefined;
  /**
   * The instance's queue of children on any instance (#333 PR 2): a node launched with
   * `placement: ChildPlacement.AnyWorker` queues its child there and waits; absent — it runs here.
   */
  readonly remoteChildren?: RemoteChildren | undefined;
  /**
   * The instance's undo of undoable actions (#340): `@Application({ compensationTimeout })` and the
   * registry of its trees' entries; absent = `seconds(15)`, no registry (a workflow run on its own).
   */
  readonly compensation?: CompensationParts | undefined;
  /**
   * The lease a pass moves the tree under (#471): what its steps' `executionContext.fence` reads;
   * absent outside a pass (a workflow run on its own, a slice).
   */
  readonly lease?: FrameLease | undefined;
  /** The active pass's post-graph wait (#1852): blocks new steps and stores late writes. */
  readonly passWait?: PassWait | undefined;
  /** A component instance from the app's container: actions and finishes with a handler. */
  readonly container: { readonly get: <T>(token: Class<T>) => T };
}
