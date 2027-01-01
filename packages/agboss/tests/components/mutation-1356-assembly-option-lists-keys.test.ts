/**
 * #1356 (shard `assembly-option-lists`): the key list of each decorator's options, with its nested bags, is exactly
 * what the decorator takes. The compiler holds each list equal to `keyof` its options type, so a key dropped from a
 * list, or a list left empty, is the only way a stray option goes unnoticed or a good one is refused: each list is
 * pinned here, key by key.
 */
import { describe, expect, it } from "vitest";
import type { OptionKeys } from "../../src/components/option-keys.js";
import * as application from "../../src/components/option-lists/application.js";
import * as azure from "../../src/components/option-lists/azure.js";
import * as bedrock from "../../src/components/option-lists/bedrock.js";
import * as components from "../../src/components/option-lists/components.js";
import * as flow from "../../src/components/option-lists/flow.js";
import * as embeddings from "../../src/components/option-lists/embeddings.js";
import * as gemini from "../../src/components/option-lists/gemini.js";
import * as http from "../../src/components/option-lists/http.js";
import * as infrastructure from "../../src/components/option-lists/infrastructure.js";
import * as pauses from "../../src/components/option-lists/pauses.js";

interface Shape {
  readonly keys: readonly string[];
  readonly nested?: Readonly<Record<string, Shape>>;
}

const shapeOf = (list: OptionKeys): Shape => ({
  keys: [...list.keys],
  ...(list.nested.size > 0
    ? { nested: Object.fromEntries([...list.nested].map(([bag, one]) => [bag, shapeOf(one)])) }
    : {}),
});

const shapesOf = (lists: Readonly<Record<string, OptionKeys>>): Readonly<Record<string, Shape>> =>
  Object.fromEntries(Object.entries(lists).map(([name, list]) => [name, shapeOf(list)]));

/** A loop policy's keys (#1525): on an agent's `executionLimits` and in `defaults.tools`. */
const LOOP_POLICY: Shape = {
  keys: ["identicalCalls", "consecutiveErrors", "windowSize", "ignoreTools"],
  nested: {
    identicalCalls: { keys: ["remindAt", "failAt"] },
    consecutiveErrors: { keys: ["remindAt", "failAt"] },
  },
};

/** A hold policy's keys (#1552): on `@Application` and `@Workflow`, the inherited escalation and one per reason. */
const HOLD_POLICY: Shape = {
  keys: [
    "escalation",
    "restored-value-invalid",
    "no-compatible-build",
    "checkpoint-unreadable",
    "required-input-missing",
    "model-snapshot-mismatch",
    "variant-unavailable",
    "effect-outcome-unknown",
    "answer-not-taken",
    "takeover-limit",
    "takeover-ceiling",
    "unrecognised",
  ],
};

const APPLICATION: Readonly<Record<string, Shape>> = {
  APPLICATION_KEYS: {
    keys: [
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
    nested: {
      holdPolicy: HOLD_POLICY,
      reflection: {
        keys: [
          "enabled",
          "rollupTtl",
          "bucketWindow",
          "anomalyReservoirPerBucket",
          "anomalyTtl",
          "stalledPauseAfter",
          "repeatAfter",
          "judges",
          "scoreLease",
          "maxCertificateAge",
        ],
      },
      deployment: {
        keys: ["heartbeatInterval", "livenessTtl", "scaleToZero", "allowScaledToZeroOlderBuilds"],
      },
      queueFairness: {
        keys: [
          "balancing",
          "maxConcurrentPerTenant",
          "maxConcurrentPerTenantOnInstance",
          "lookAgainAfter",
        ],
      },
      recovery: { keys: ["maxTakeovers"] },
      executionLimits: {
        keys: [
          "childClaimTimeout",
          "shutdownTimeout",
          "maxConcurrentSteps",
          "maxAnswerTakes",
          "compensationTimeout",
          "erasureLookTimeout",
          "maxErasureRetryPause",
        ],
      },
      defaults: {
        keys: [
          "files",
          "models",
          "router",
          "guardrail",
          "tools",
          "actions",
          "workflows",
          "softLimits",
        ],
        nested: {
          files: {
            keys: [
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
            ],
          },
          models: {
            keys: ["model", "temperature", "maxTokens", "reasoning", "cache"],
          },
          router: {
            keys: ["model"],
          },
          guardrail: {
            keys: ["model"],
          },
          tools: {
            keys: ["maxToolCalls", "maxResultSize", "loopPolicy"],
            nested: { loopPolicy: LOOP_POLICY },
          },
          actions: {
            keys: ["timeout"],
          },
          workflows: {
            keys: ["placement"],
          },
          softLimits: {
            keys: [
              "exceedP99Factor",
              "maxExpectedDuration",
              "maxExpectedOutputTokens",
              "maxExpectedUsd",
              "markAnomaly",
            ],
          },
        },
      },
    },
  },
  WORKFLOW_KEYS: {
    keys: [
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
    nested: {
      softLimits: {
        keys: [
          "exceedP99Factor",
          "maxExpectedDuration",
          "maxExpectedOutputTokens",
          "maxExpectedUsd",
          "markAnomaly",
        ],
      },
      holdPolicy: HOLD_POLICY,
      defaults: {
        keys: ["files", "models", "router", "guardrail", "tools", "actions"],
        nested: {
          files: {
            keys: [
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
            ],
          },
          models: {
            keys: ["model", "temperature", "maxTokens", "reasoning", "cache"],
          },
          router: {
            keys: ["model"],
          },
          guardrail: {
            keys: ["model"],
          },
          tools: {
            keys: ["maxToolCalls", "maxResultSize", "loopPolicy"],
            nested: { loopPolicy: LOOP_POLICY },
          },
          actions: {
            keys: ["timeout"],
          },
        },
      },
      executionLimits: {
        keys: ["maxSteps", "maxDepth", "maxPathDepth", "maxConcurrency"],
      },
    },
  },
};
const COMPONENTS: Readonly<Record<string, Shape>> = {
  BUDGET_KEYS: {
    keys: ["name", "description", "deps", "scope", "workflow", "period", "maxSpend", "maxTokens"],
  },
  FILE_POLICY_KEYS: {
    keys: [
      "name",
      "description",
      "ttl",
      "maxFiles",
      "maxFileSize",
      "maxTotalFileSize",
      "allowedMediaTypes",
      "allowedOrigins",
      "fetchTimeout",
      "fetchPool",
    ],
  },
  GUARDRAIL_KEYS: {
    keys: [
      "name",
      "description",
      "timeout",
      "deps",
      "prompt",
      "promptVariables",
      "model",
      "modelProvider",
      "threshold",
      "refusal",
    ],
  },
  INJECTABLE_KEYS: {
    keys: ["deps", "injectAs", "effect", "reason"],
  },
  JUDGE_KEYS: {
    keys: [
      "name",
      "output",
      "description",
      "prompt",
      "threshold",
      "model",
      "modelProvider",
      "maxModelCalls",
      "timeout",
      "deps",
    ],
  },
  MEMORY_KEYS: {
    keys: [
      "name",
      "description",
      "ttl",
      "uncompactedTurns",
      "turnsBetweenCompactions",
      "keptHistory",
      "compaction",
      "deps",
    ],
  },
  PII_POLICY_KEYS: {
    keys: [
      "files",
      "name",
      "description",
      "rules",
      "model",
      "modelProvider",
      "secret",
      "previousSecret",
      "deps",
      "action",
      "timeout",
      "maxMatchLength",
    ],
  },
  RAG_KEYS: {
    keys: [
      "name",
      "description",
      "scope",
      "topK",
      "reranker",
      "onEmptyIndex",
      "version",
      "embeddingModel",
      "dimensions",
      "embeddingProvider",
      "retrieval",
      "deps",
    ],
  },
  RAG_RERANKER_KEYS: {
    keys: [
      "name",
      "description",
      "candidates",
      "maxCandidateLength",
      "onFailure",
      "deps",
      "model",
      "modelProvider",
      "prompt",
    ],
  },
  TOOL_INTERCEPTOR_KEYS: {
    keys: ["name", "description", "deps"],
  },
  TOOL_KEYS: {
    keys: [
      "name",
      "description",
      "approval",
      "effect",
      "reason",
      "timeout",
      "maxResultSize",
      "maxModelCalls",
      "toolInterceptors",
      "excludeToolInterceptors",
      "parameterPrompts",
      "preferInstead",
      "input",
      "output",
      "deps",
    ],
  },
};
const FLOW: Readonly<Record<string, Shape>> = {
  LOOP_POLICY_KEYS: LOOP_POLICY,
  ACTION_KEYS: {
    keys: [
      "name",
      "description",
      "effect",
      "reason",
      "input",
      "output",
      "compensateWith",
      "committedBy",
      "timeout",
      "deps",
    ],
  },
  AGENT_KEYS: {
    keys: [
      "name",
      "description",
      "prompt",
      "promptVariables",
      "model",
      "modelProvider",
      "input",
      "output",
      "executionLimits",
      "tools",
      "reasoning",
      "rag",
      "temperature",
      "maxTokens",
      "cache",
      "judges",
      "guardrails",
      "excludeGuardrails",
      "piiPolicies",
      "excludePiiPolicies",
      "toolInterceptors",
      "excludeToolInterceptors",
      "memory",
      "files",
    ],
    nested: {
      executionLimits: {
        keys: ["maxVisits", "maxModelCalls", "maxToolCalls", "maxRetries", "loopPolicy"],
        nested: { loopPolicy: LOOP_POLICY },
      },
    },
  },
  ARBITER_KEYS: {
    keys: [
      "name",
      "description",
      "model",
      "modelProvider",
      "prompt",
      "criteria",
      "maxModelCalls",
      "timeout",
      "deps",
    ],
  },
  ROUTER_KEYS: {
    keys: [
      "name",
      "description",
      "input",
      "maxVisits",
      "decidedBy",
      "routes",
      "model",
      "modelProvider",
      "prompt",
      "promptVariables",
      "timeout",
      "deps",
      "guardrails",
      "excludeGuardrails",
      "piiPolicies",
      "excludePiiPolicies",
      "memory",
    ],
  },
  WORKFLOW_FINISH_KEYS: {
    keys: ["name", "description", "output"],
  },
  WORKFLOW_START_KEYS: {
    keys: ["name", "description", "input"],
  },
};
const INFRASTRUCTURE: Readonly<Record<string, Shape>> = {
  A2A_AGENT_KEYS: {
    keys: [
      "name",
      "url",
      "headers",
      "timeout",
      "target",
      "costPerCall",
      "mesh",
      "allowedOrigins",
      "deps",
      "injectAs",
      "input",
      "output",
      "effect",
      "reason",
    ],
  },
  A2A_ENDPOINT_KEYS: {
    keys: [
      "name",
      "version",
      "description",
      "ttl",
      "skills",
      "defaultSkill",
      "provider",
      "cardFileFields",
    ],
  },
  CLUSTER_STORAGE_KEYS: {
    keys: ["name", "description", "driver"],
  },
  DATABASE_STORAGE_KEYS: {
    keys: [
      "name",
      "description",
      "driver",
      "auditLogTtl",
      "ledgerEntriesTtl",
      "idempotencySecret",
      "previousIdempotencySecret",
      "piiSecret",
      "previousPiiSecret",
      "anonymisationSecret",
      "compression",
      "additionalDecoders",
      "unknownCodecWait",
    ],
  },
  DECISIONS_DRIVER_KEYS: {
    keys: ["baseUrl", "apiKey", "headers", "path", "knownModels"],
  },
  EVAL_SUITE_KEYS: {
    keys: [
      "name",
      "description",
      "start",
      "target",
      "tenant",
      "execution",
      "toolEvalMode",
      "toolCassette",
      "sandbox",
      "modelCassette",
      "judges",
      "tools",
      "modelProvider",
      "beforeAttempt",
      "afterAttempt",
      "runs",
      "cascade",
      "slices",
      "sliceTolerance",
      "driftMinSamples",
      "pareto",
      "ratchetNoiseFloor",
      "cases",
      "casesFrom",
      "holdoutReference",
      "holdoutMaxGap",
      "holdoutBudget",
    ],
  },
  MCP_ENDPOINT_KEYS: {
    keys: ["name", "version", "description", "tools"],
  },
  MCP_SERVER_KEYS: {
    keys: [
      "name",
      "tools",
      "toolEffects",
      "effect",
      "reason",
      "injectAs",
      "transport",
      "target",
      "timeout",
      "costPerCall",
      "maxConcurrentCalls",
      "command",
      "args",
      "env",
      "inheritSystemEnv",
      "url",
      "headers",
    ],
  },
  MESH_KEYS: {
    keys: [
      "name",
      "description",
      "signingKey",
      "inboundMode",
      "deduplicationTtl",
      "maxHops",
      "envelopeTtl",
      "maxClockSkew",
      "peers",
    ],
  },
  MODEL_PROVIDER_KEYS: {
    keys: [
      "name",
      "description",
      "timeout",
      "maxStreamDuration",
      "cost",
      "retryPolicy",
      "rateLimitPolicy",
      "circuitBreakerPolicy",
      "fallback",
      "reasoning",
      "promptCaching",
      "deps",
      "driver",
      "model",
      "models",
    ],
  },
  OBJECT_STORAGE_KEYS: {
    keys: ["name", "description", "driver"],
  },
  OPENAI_COMPATIBLE_DRIVER_KEYS: {
    keys: ["baseUrl", "apiKey", "headers", "requestFields"],
  },
  ANTHROPIC_DRIVER_KEYS: {
    keys: ["apiKey", "baseUrl", "anthropicVersion", "betas", "headers"],
  },
  OPENROUTER_DRIVER_KEYS: {
    keys: ["apiKey", "baseUrl", "headers", "routing", "transforms"],
    nested: {
      routing: {
        keys: ["order", "only", "ignore", "sort", "quantizations", "allowFallbacks"],
      },
    },
  },
  OPENROUTER_ROUTING_KEYS: {
    keys: ["order", "only", "ignore", "sort", "quantizations", "allowFallbacks"],
  },
};
const GEMINI: Readonly<Record<string, Shape>> = {
  GEMINI_DRIVER_KEYS: {
    keys: ["apiKey", "baseUrl", "headers"],
  },
  VERTEX_GEMINI_DRIVER_KEYS: {
    keys: ["project", "location", "auth", "credentials", "tokenUrl", "headers"],
  },
};
const EMBEDDINGS: Readonly<Record<string, Shape>> = {
  OPENAI_COMPATIBLE_EMBEDDINGS_DRIVER_KEYS: {
    keys: ["baseUrl", "apiKey", "headers", "requestFields", "maxBatchSize", "knownModels"],
  },
  GEMINI_EMBEDDINGS_DRIVER_KEYS: {
    keys: ["apiKey", "baseUrl", "headers", "maxBatchSize", "knownModels"],
  },
  VERTEX_GEMINI_EMBEDDINGS_DRIVER_KEYS: {
    keys: [
      "project",
      "location",
      "auth",
      "credentials",
      "tokenUrl",
      "headers",
      "maxBatchSize",
      "knownModels",
    ],
  },
};
const PAUSES: Readonly<Record<string, Shape>> = {
  CHANNEL_INTERPRETER_KEYS: {
    keys: ["name", "description", "model", "modelProvider", "prompt", "promptVariables", "deps"],
  },
  CHANNEL_KEYS: {
    keys: [
      "name",
      "description",
      "deps",
      "target",
      "ttl",
      "timeout",
      "pollInterval",
      "maxPollInterval",
    ],
  },
  CHANNEL_LISTENER_KEYS: {
    keys: ["name", "description", "deps", "includePauseIds"],
  },
  CHANNEL_SELECTOR_KEYS: {
    keys: ["name", "description", "target", "timeout", "deps"],
  },
  EXTERNAL_TASK_KEYS: {
    keys: [
      "name",
      "description",
      "respondent",
      "timeout",
      "calendar",
      "remindBefore",
      "escalationLimits",
      "escalatesTo",
      "channelInterpreter",
      "deps",
      "input",
      "output",
      "maxVisits",
    ],
  },
  HEALTH_CHECK_KEYS: {
    keys: ["name", "description", "timeout", "deps"],
  },
  OBSERVER_KEYS: {
    keys: ["name", "description", "workflows", "agents", "includeShadows", "deps"],
  },
  SCHEDULE_KEYS: {
    keys: [
      "name",
      "description",
      "cron",
      "every",
      "timeZone",
      "start",
      "input",
      "tenant",
      "calendar",
      "whenNonWorking",
      "calendarSearchWindow",
      "maxCalendarProbes",
      "overlapPolicy",
      "misfirePolicy",
      "misfireGrace",
      "enabled",
      "timeout",
      "deps",
    ],
  },
  TOOL_APPROVAL_KEYS: {
    keys: [
      "name",
      "description",
      "respondent",
      "timeout",
      "calendar",
      "remindBefore",
      "escalationLimits",
      "escalatesTo",
      "channelInterpreter",
      "deps",
      "input",
      "output",
      "maxVisits",
    ],
  },
  WORKING_CALENDAR_KEYS: {
    keys: ["name", "description", "timeout", "week", "deps"],
  },
};

/** The authenticators' keys (#1626). */
const HTTP: Readonly<Record<string, Shape>> = {
  HTTP_AUTHENTICATOR_KEYS: {
    keys: ["name", "description", "schemes", "deps"],
  },
  CONTROL_PLANE_AUTHENTICATOR_KEYS: {
    keys: ["name", "description", "deps"],
  },
};

/** The Bedrock driver factories' keys (#1618). */
const BEDROCK: Readonly<Record<string, Shape>> = {
  BEDROCK_DRIVER_KEYS: {
    keys: ["region", "auth", "baseUrl", "headers", "guardrail", "knownModels"],
  },
  BEDROCK_EMBEDDINGS_DRIVER_KEYS: {
    keys: ["region", "auth", "baseUrl", "headers", "normalize", "maxBatchSize", "knownModels"],
  },
};

/** The Azure OpenAI driver factories' keys (#1618). */
const AZURE: Readonly<Record<string, Shape>> = {
  AZURE_OPENAI_DRIVER_KEYS: {
    keys: ["endpoint", "auth", "mode", "apiVersion", "deployments", "headers", "knownModels"],
  },
  AZURE_OPENAI_EMBEDDINGS_DRIVER_KEYS: {
    keys: [
      "endpoint",
      "auth",
      "mode",
      "apiVersion",
      "deployments",
      "headers",
      "maxBatchSize",
      "knownModels",
    ],
  },
};

describe("#1356: the key lists of the decorators' options", () => {
  it.each([
    ["application", application, APPLICATION],
    ["azure", azure, AZURE],
    ["bedrock", bedrock, BEDROCK],
    ["components", components, COMPONENTS],
    ["flow", flow, FLOW],
    ["embeddings", embeddings, EMBEDDINGS],
    ["gemini", gemini, GEMINI],
    ["http", http, HTTP],
    ["infrastructure", infrastructure, INFRASTRUCTURE],
    ["pauses", pauses, PAUSES],
  ] as const)("%s: every list is exactly its keys", (_name, lists, expected) => {
    expect(shapesOf(lists)).toEqual(expected);
  });
});
