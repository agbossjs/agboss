import { ConfigError } from "../core/error-families/config-errors.js";
import type { McpServerConfig } from "../config/mcp-server-config.js";
import type { DtoClass } from "../dto/types.js";
import type { Bytes, Milliseconds } from "../units/index.js";
import type { ServerTools } from "./mcp-client.js";
import type { Class, Token } from "./injection.js";
import type { StepEffectClass } from "./step-effect.js";
import type { ServiceEffectClass } from "./service-effect.js";
import type { ChannelOptions, PreferredToolLink } from "./decorators.js";
import type { McpEndpointOptions } from "../mcp/mcp-endpoint.decorator.js";

/** `@Tool` — its options as recorded. */
export interface ToolMeta {
  readonly name: string;
  readonly description: string;
  /** The `@ToolApproval` its calls wait for (#1307). */
  readonly approval?: Class;
  /** What a repeat of its step does (#1459); a JS caller may leave it out: `[effect.undeclared]`. */
  readonly effect?: StepEffectClass;
  /** Why a repeat is acceptable: set with `effect: "at-least-once"` only. */
  readonly reason?: string;
  /** How long one call may run (`seconds(5)`); default 30 s. */
  readonly timeout?: Milliseconds;
  /** What a model reads of one result at most (`kilobytes(256)`); default `defaults.tools`. */
  readonly maxResultSize?: Bytes;
  /** The decisions one call may ask (#1462): required of a tool that injects `DecisionModel`. */
  readonly maxModelCalls?: number;
  /** `@ToolInterceptor` classes of this tool, over its agent's, workflow's and application's (#384). */
  readonly toolInterceptors?: readonly Class[];
  /** Inherited tool interceptors this tool removes (#384). */
  readonly excludeToolInterceptors?: readonly Class[];
  /** Its own words per top-level input field (#1527). */
  readonly parameterPrompts?: Readonly<Partial<Record<string, string>>>;
  /** Sibling tools its model should prefer (#1527). */
  readonly preferInstead?: readonly PreferredToolLink[];
  readonly input: DtoClass;
  readonly output: DtoClass;
  readonly deps: readonly Token[];
}

/** What a decorator recorded about a class. */
export type ComponentMeta =
  | { readonly kind: "tool"; readonly meta: ToolMeta }
  | {
      readonly kind: "mcp-server";
      readonly meta: {
        readonly name: string;
        readonly config: McpServerConfig;
        readonly tools: ServerTools;
        /** What the server says it does (#1459); a JS caller may leave it out: it counts as `writes-external`. */
        readonly effect?: ServiceEffectClass;
        readonly reason?: string;
        /** Per server tool, where it differs from the server. */
        readonly toolEffects?: Readonly<Record<string, string>>;
      };
    }
  /** `@McpEndpoint` (`@agboss/core/mcp`): what `connectMcp` / `mcpHttpListener` expose to MCP clients. */
  | { readonly kind: "mcp-endpoint"; readonly meta: McpEndpointOptions }
  /** `@A2AEndpoint` (`@agboss/core/a2a`, #1320): what `a2aHttpListener` serves to A2A callers. */
  | {
      readonly kind: "a2a-endpoint";
      readonly meta: import("../a2a/a2a-endpoint.decorator.js").A2AEndpointMeta;
    }
  | {
      readonly kind: "channel";
      readonly meta: ChannelOptions & { readonly deps: readonly Token[] };
    }
  | {
      readonly kind: "injectable";
      readonly meta: {
        readonly deps: readonly Token[];
        /** What the service says it does (#1459); none: pure unless the check finds a reason it must say. */
        readonly effect?: ServiceEffectClass;
        readonly reason?: string;
        /** The file that declares it (#1620): a dry run refuses a project service that says nothing of its effect. */
        readonly source?: string;
      };
    }
  | {
      readonly kind: "rag";
      readonly meta: {
        readonly name: string;
        readonly description: string;
        /** Whose content it serves; checked at assembly — a JS caller may leave it out. */
        readonly scope: import("../rag/types.js").RagScope;
        /** What the agent gets per retrieval. */
        readonly topK: number;
        /** A `@RagReranker` class: fetch its `candidates`, keep `topK`. */
        readonly reranker?: Class;
        /** What a search of an index with no documents does; absent: `FailStep`. */
        readonly onEmptyIndex?: import("../rag/types.js").EmptyIndexPolicy;
        /** Its embedding model, vector length and provider (#1519); checked at assembly. */
        readonly embeddingModel?: string;
        readonly dimensions?: number;
        readonly embeddingProvider?: Class;
        /** How it retrieves (#1551); checked at assembly. */
        readonly retrieval?: import("../rag/retrieval-policy.js").RagRetrievalPolicy;
        readonly deps: readonly Token[];
      };
    }
  /** `@RagReranker`: re-orders a knowledge base's candidates — by model or by code. */
  | {
      readonly kind: "reranker";
      readonly meta: import("../rag/reranker.decorator.js").RecordedRerankerMeta;
    }
  /** `@PiiPolicy` (#120): declarative rules, or a project's own detector. */
  | {
      readonly kind: "pii-policy";
      readonly meta: import("../pii/pii-policy.decorator.js").PiiPolicyMeta;
    }
  /** `@InputGuardrail` / `@OutputGuardrail` (#120). */
  | {
      readonly kind: "guardrail";
      readonly meta: import("./policy-decorators.js").GuardrailMeta;
    }
  /** `@ToolInterceptor` (#384): before / after an agent's tool calls. */
  | {
      readonly kind: "tool-interceptor";
      readonly meta: import("../tool-interceptors/decorator.js").ToolInterceptorMeta;
    }
  /** `@Memory` (#1303): how long a thread is kept, what readers see of it and how old turns are summarised. */
  | {
      readonly kind: "memory";
      readonly meta: import("../memory/memory.decorator.js").MemoryMeta;
    }
  /** `@Mesh` (#1320): the application's identity and rules in the mesh, listed in `@Application({ mesh })`. */
  | { readonly kind: "mesh"; readonly meta: import("../mesh/mesh.decorator.js").MeshMeta }
  | {
      readonly kind: "judge";
      readonly meta: import("./judge-decorators.js").JudgeRecord;
    }
  /** `@Budget` (#261): a money limit, listed in `@Application({ budgets })`. */
  | { readonly kind: "budget"; readonly meta: import("../budgets/budget.js").BudgetMeta }
  /** `@HealthCheck` (#300): a readiness check, listed in `@Application({ healthChecks })`. */
  | {
      readonly kind: "health-check";
      readonly meta: import("../health/health-check.js").HealthCheckMeta;
    }
  /** `@Schedule` (#1615): a recurring start of a workflow, listed in `@Application({ schedules })`. */
  | {
      readonly kind: "schedule";
      readonly meta: import("../schedules/schedule.decorator.js").ScheduleMeta;
    }
  /** `@ChannelSelector` (#1307): picks the channel when two or more serve one target. */
  | {
      readonly kind: "channel-selector";
      readonly meta: import("../channels/channel-selector.js").ChannelSelectorMeta;
    }
  /** `@HttpAuthenticator` (#1316): who calls an HTTP listener, named by the listener's `authenticator`. */
  | {
      readonly kind: "http-authenticator";
      readonly meta: import("../http/http-authenticator.js").HttpAuthenticatorMeta;
    }
  /** `@ControlPlaneAuthenticator` (#1626): who calls the remote control plane, named by the listener's `authenticator`. */
  | {
      readonly kind: "control-plane-authenticator";
      readonly meta: import("../http/control-plane/authenticator.decorator.js").ControlPlaneAuthenticatorMeta;
    }
  /** `@FilePolicy` (#1316): what a workflow's files may be, named by `filePolicy` on `@Workflow`. */
  | {
      readonly kind: "file-policy";
      readonly meta: import("../files/file-policy.js").FilePolicyMeta;
    }
  /** `@Observer` (#1343): an execution observer, listed in `@Application({ observers })`. */
  | { readonly kind: "observer"; readonly meta: import("../core/observer-hooks.js").ObserverMeta }
  /** `@ChannelListener` (#940, #1310c): an application-wide listener of every pause, listed in `channelListeners`. */
  | {
      readonly kind: "channel-listener";
      readonly meta: import("../pause/channel-listener.js").ChannelListenerMeta;
    }
  /** `@WorkingCalendar` (#944): a working-time calendar, listed in `providers`. */
  | {
      readonly kind: "working-calendar";
      readonly meta: import("../calendar/working-calendar.js").WorkingCalendarMeta;
    }
  | { readonly kind: "a2a-agent"; readonly meta: import("../a2a/a2a-decorator.js").A2AAgentMeta }
  /** `@DatabaseStorage` / `@ClusterStorage` / `@ObjectStorage` (#1321): where the rows go, listed in `@Application({ storage })`. */
  | {
      readonly kind: "database-storage";
      readonly meta: import("../storage/storage-decorators.js").DatabaseStorageMeta;
    }
  | {
      readonly kind: "cluster-storage";
      readonly meta: import("../storage/storage-decorators.js").ClusterStorageMeta;
    }
  | {
      readonly kind: "object-storage";
      readonly meta: import("../storage/storage-decorators.js").ObjectStorageMeta;
    };

/** Decorator metadata per class. Symbol.metadata is not available at runtime on Node 26. */
const components = new WeakMap<object, ComponentMeta>();

export const recordComponent = (target: object, meta: ComponentMeta): void => {
  components.set(target, meta);
};

export const componentOf = (target: object): ComponentMeta | undefined => components.get(target);

export function requireComponent<K extends ComponentMeta["kind"]>(
  target: Class,
  kind: K,
  where: string,
): Extract<ComponentMeta, { kind: K }> {
  const meta = componentOf(target);
  if (meta?.kind !== kind) {
    throw new ConfigError.Component({
      message: `${where}: ${target.name || "(anonymous class)"} is not a @${kindName[kind]} component`,
    });
  }
  return meta as Extract<ComponentMeta, { kind: K }>;
}

const kindName: Readonly<Record<ComponentMeta["kind"], string>> = {
  "pii-policy": "@PiiPolicy",
  guardrail: "@InputGuardrail / @OutputGuardrail",
  memory: "@Memory",
  mesh: "@Mesh",
  "tool-interceptor": "@ToolInterceptor",
  tool: "Tool",
  "mcp-server": "McpServer",
  "mcp-endpoint": "McpEndpoint",
  "a2a-endpoint": "A2AEndpoint",
  "a2a-agent": "A2AAgent",
  injectable: "Injectable",
  rag: "Rag",
  reranker: "RagReranker",
  judge: "Judge",
  channel: "Channel",
  "channel-selector": "ChannelSelector",
  "http-authenticator": "HttpAuthenticator",
  "control-plane-authenticator": "ControlPlaneAuthenticator",
  "file-policy": "FilePolicy",
  budget: "Budget",
  "health-check": "HealthCheck",
  schedule: "Schedule",
  observer: "Observer",
  "channel-listener": "ChannelListener",
  "working-calendar": "WorkingCalendar",
  "database-storage": "DatabaseStorage",
  "cluster-storage": "ClusterStorage",
  "object-storage": "ObjectStorage",
};
