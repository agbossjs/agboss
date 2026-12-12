/** The keys of @Application, @Workflow and their `defaults`: each list is held equal to `keyof` its options type (see `option-keys.ts`). */
import type {
  ApplicationExecutionLimits,
  ApplicationOptions,
} from "../../application/application.js";
import type { ApplicationDeploymentOptions } from "../../application/deployment.js";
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
import { optionKeys } from "../option-keys.js";
import { LOOP_POLICY_KEYS } from "./flow.js";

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
  "transcriptionModel",
  "redactionModel",
  "redactionValues",
  "transcriptionMaxTokens",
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

const APPLICATION_DEFAULTS = optionKeys<ApplicationDefaults>()(
  ["files", "models", "router", "guardrail", "tools", "actions", "workflows"],
  {
    files: FILE_DEFAULTS,
    models: MODEL_DEFAULTS,
    router: ROUTER_DEFAULTS,
    guardrail: GUARDRAIL_DEFAULTS,
    tools: TOOL_DEFAULTS,
    actions: ACTION_DEFAULTS,
    workflows: CHILD_DEFAULTS,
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
    "budgets",
    "observers",
    "healthChecks",
    "modelProvider",
    "mesh",
    "endpoints",
    "executionLimits",
    "isolatedWorker",
    "deployment",
    "retention",
    "tenantContext",
    "executionContext",
    "piiPolicies",
    "guardrails",
    "toolInterceptors",
    "defaults",
  ],
  {
    executionLimits: optionKeys<ApplicationExecutionLimits>()([
      "childClaimTimeout",
      "shutdownTimeout",
      "maxConcurrentSteps",
      "compensationTimeout",
    ]),
    deployment: optionKeys<ApplicationDeploymentOptions>()([
      "heartbeatInterval",
      "livenessTtl",
      "scaleToZero",
      "allowScaledToZeroOlderBuilds",
    ]),
    defaults: APPLICATION_DEFAULTS,
  },
);

export const WORKFLOW_KEYS = optionKeys<WorkflowOptions>()(
  [
    "name",
    "version",
    "flow",
    "historyTtl",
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
  ],
  {
    defaults: WORKFLOW_DEFAULTS,
    executionLimits: optionKeys<WorkflowExecutionLimits>()([
      "maxSteps",
      "maxDepth",
      "maxPathDepth",
      "maxConcurrency",
    ]),
  },
);
