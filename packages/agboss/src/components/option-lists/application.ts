/** The keys of @Application, @Workflow and their `defaults`: each list is held equal to `keyof` its options type (see `option-keys.ts`). */
import type {
  ApplicationExecutionLimits,
  ApplicationOptions,
} from "../../application/application.js";
import type { ApplicationDeploymentOptions } from "../../application/deployment.js";
import type { ApplicationQueueFairnessOptions } from "../../application/queue-fairness.js";
import type { ApplicationRecoveryOptions } from "../../application/recovery-options.js";
import type { FileDefaults } from "../../files/model-files.js";
import type {
  ActionDefaults,
  ApplicationDefaults,
  ChildWorkflowDefaults,
  GuardrailDefaults,
  ModelDefaults,
  RouterDefaults,
  ToolDefaults,
  WorkflowDefaults,
  WorkflowExecutionLimits,
  WorkflowOptions,
} from "../../flow/decorators/workflow.js";
import type { SoftLimitOptions } from "../../application/soft-limits.js";
import type { HoldPolicy } from "../../application/hold-policy.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { optionKeys } from "../option-keys.js";
import { LOOP_POLICY_KEYS } from "./flow.js";
import { REFLECTION_KEYS } from "./reflection.js";

const MODEL_DEFAULTS = optionKeys<ModelDefaults>()([
  "model",
  "temperature",
  "maxTokens",
  "reasoning",
  "cache",
]);

const ROUTER_DEFAULTS = optionKeys<RouterDefaults>()(["model"]);

const GUARDRAIL_DEFAULTS = optionKeys<GuardrailDefaults>()(["model"]);

const ACTION_DEFAULTS = optionKeys<ActionDefaults>()(["timeout"]);

const TOOL_DEFAULTS = optionKeys<ToolDefaults>()(["maxToolCalls", "maxResultSize", "loopPolicy"], {
  loopPolicy: LOOP_POLICY_KEYS,
});

const FILE_DEFAULTS = optionKeys<FileDefaults>()([
  "sources",
  "views",
  "maxFileSize",
  "maxTotalFileSize",
  "maxFiles",
  "allowedMediaTypes",
  "answerFiles",
  "guardToolResultFiles",
  "verifyRedaction",
  "transcriptionModel",
  "redactionModel",
  "redactionValues",
  "transcriptionMaxTokens",
]);

/** The keys of `holdPolicy` (#1552): the escalation every reason inherits, and one policy per reason. */
const HOLD_POLICY_KEYS = optionKeys<HoldPolicy>()([
  "escalation",
  HoldReason.RestoredValueInvalid,
  HoldReason.NoCompatibleBuild,
  HoldReason.CheckpointUnreadable,
  HoldReason.RequiredInputMissing,
  HoldReason.ModelSnapshotMismatch,
  HoldReason.AnswerNotTaken,
  HoldReason.TakeoverLimit,
  HoldReason.TakeoverCeiling,
  HoldReason.Unrecognised,
]);

const CHILD_DEFAULTS = optionKeys<ChildWorkflowDefaults>()(["placement"]);

const WORKFLOW_DEFAULTS = optionKeys<WorkflowDefaults>()(
  ["files", "models", "router", "guardrail", "tools", "actions"],
  {
    files: FILE_DEFAULTS,
    models: MODEL_DEFAULTS,
    router: ROUTER_DEFAULTS,
    guardrail: GUARDRAIL_DEFAULTS,
    tools: TOOL_DEFAULTS,
    actions: ACTION_DEFAULTS,
  },
);

/** The keys of soft tail limits (#1550): `@Workflow({ softLimits })` and `defaults.softLimits`. */
const SOFT_LIMIT_KEYS = optionKeys<SoftLimitOptions>()([
  "exceedP99Factor",
  "maxExpectedDuration",
  "maxExpectedOutputTokens",
  "maxExpectedUsd",
  "markAnomaly",
]);

const APPLICATION_DEFAULTS = optionKeys<ApplicationDefaults>()(
  ["files", "models", "router", "guardrail", "tools", "actions", "workflows", "softLimits"],
  {
    files: FILE_DEFAULTS,
    models: MODEL_DEFAULTS,
    router: ROUTER_DEFAULTS,
    guardrail: GUARDRAIL_DEFAULTS,
    tools: TOOL_DEFAULTS,
    actions: ACTION_DEFAULTS,
    workflows: CHILD_DEFAULTS,
    softLimits: SOFT_LIMIT_KEYS,
  },
);

export const APPLICATION_KEYS = optionKeys<ApplicationOptions>()(
  [
    "name",
    "version",
    "workflows",
    "providers",
    "promptVariables",
    "channels",
    "channelSelectors",
    "channelListeners",
    "services",
    "storage",
    "secrets",
    "budgets",
    "observers",
    "healthChecks",
    "schedules",
    "modelProvider",
    "mesh",
    "endpoints",
    "executionLimits",
    "isolatedWorker",
    "deployment",
    "queueFairness",
    "recovery",
    "retention",
    "tenantContext",
    "executionContext",
    "piiPolicies",
    "guardrails",
    "toolInterceptors",
    "defaults",
    "holdPolicy",
    "reflection",
    "pendingCallWarningAfter",
  ],
  {
    holdPolicy: HOLD_POLICY_KEYS,
    reflection: REFLECTION_KEYS,
    executionLimits: optionKeys<ApplicationExecutionLimits>()([
      "childClaimTimeout",
      "shutdownTimeout",
      "maxConcurrentSteps",
      "maxAnswerTakes",
      "compensationTimeout",
      "erasureLookTimeout",
      "maxErasureRetryPause",
    ]),
    deployment: optionKeys<ApplicationDeploymentOptions>()([
      "heartbeatInterval",
      "livenessTtl",
      "scaleToZero",
      "allowScaledToZeroOlderBuilds",
    ]),
    queueFairness: optionKeys<ApplicationQueueFairnessOptions>()([
      "balancing",
      "maxConcurrentPerTenant",
      "maxConcurrentPerTenantOnInstance",
      "lookAgainAfter",
    ]),
    recovery: optionKeys<ApplicationRecoveryOptions>()(["maxTakeovers"]),
    defaults: APPLICATION_DEFAULTS,
  },
);

export const WORKFLOW_KEYS = optionKeys<WorkflowOptions>()(
  [
    "name",
    "version",
    "flow",
    "historyTtl",
    "runTtl",
    "executionLimits",
    "defaults",
    "placement",
    "budget",
    "modelProvider",
    "providers",
    "services",
    "piiPolicies",
    "excludePiiPolicies",
    "guardrails",
    "toolInterceptors",
    "excludeToolInterceptors",
    "memory",
    "filePolicy",
    "promptVariables",
    "softLimits",
    "holdPolicy",
    "features",
  ],
  {
    softLimits: SOFT_LIMIT_KEYS,
    holdPolicy: HOLD_POLICY_KEYS,
    defaults: WORKFLOW_DEFAULTS,
    executionLimits: optionKeys<WorkflowExecutionLimits>()([
      "maxSteps",
      "maxDepth",
      "maxPathDepth",
      "maxConcurrency",
    ]),
  },
);
