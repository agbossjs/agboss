import { ComponentKind } from "@agboss/core";
import type { ComponentDecoratorName } from "@agboss/core/internal";

/**
 * Which test each kind of component needs (#997, #1453 decisions 32 and 43), told by `ComponentKind`
 * and not by the list of decorators: a kind added later says which tier it is in, and a test fails
 * for one that does not (`tests/analysis/test-tiers.test.ts`).
 *
 * - `code`: behaviour of the project's own — a unit or integration test with assertions (tier 1);
 * - `flow`: a workflow or an agent — a test that runs it (tier 2);
 * - `conditional`: a declaration that is code only where it has a method of its own (a guardrail,
 *   a PII policy, a memory, a finish, an approval, an external task, a reranker, a schedule, a model provider, an
 *   MCP server, an A2A agent): tier 1 with a method, tier 3 without;
 * - `declarative`: data and nothing that runs — a policy, a storage, a mesh, an endpoint, a suite
 *   (tier 3): no test is asked for.
 */
export type TestTier = "code" | "flow" | "conditional" | "declarative";

export const TIER_OF_KIND: Readonly<Record<ComponentKind, TestTier>> = {
  [ComponentKind.Application]: "declarative",
  [ComponentKind.Workflow]: "flow",
  [ComponentKind.WorkflowStart]: "declarative",
  [ComponentKind.WorkflowFinish]: "conditional",
  [ComponentKind.Agent]: "flow",
  [ComponentKind.Action]: "code",
  [ComponentKind.Router]: "code",
  [ComponentKind.Arbiter]: "code",
  [ComponentKind.Tool]: "code",
  [ComponentKind.ToolInterceptor]: "code",
  [ComponentKind.ToolApproval]: "conditional",
  [ComponentKind.ExternalTask]: "conditional",
  [ComponentKind.Channel]: "code",
  [ComponentKind.ChannelSelector]: "code",
  [ComponentKind.WorkingCalendar]: "code",
  [ComponentKind.ChannelListener]: "code",
  [ComponentKind.ChannelInterpreter]: "code",
  [ComponentKind.Memory]: "conditional",
  [ComponentKind.Rag]: "code",
  [ComponentKind.RagReranker]: "conditional",
  [ComponentKind.Guardrail]: "conditional",
  [ComponentKind.Injectable]: "code",
  [ComponentKind.PiiPolicy]: "conditional",
  [ComponentKind.FilePolicy]: "declarative",
  [ComponentKind.FileRedactor]: "code",
  [ComponentKind.FileTranscriber]: "code",
  [ComponentKind.Judge]: "code",
  [ComponentKind.EvalSuite]: "declarative",
  [ComponentKind.Budget]: "code",
  [ComponentKind.ModelProvider]: "conditional",
  [ComponentKind.DatabaseStorage]: "declarative",
  [ComponentKind.ClusterStorage]: "declarative",
  [ComponentKind.ObjectStorage]: "declarative",
  [ComponentKind.Mesh]: "declarative",
  [ComponentKind.HttpAuthenticator]: "code",
  [ComponentKind.ControlPlaneAuthenticator]: "code",
  [ComponentKind.Observer]: "code",
  [ComponentKind.HealthCheck]: "code",
  [ComponentKind.Schedule]: "conditional",
  [ComponentKind.McpServer]: "conditional",
  [ComponentKind.McpEndpoint]: "declarative",
  [ComponentKind.A2AAgent]: "conditional",
  [ComponentKind.A2AEndpoint]: "declarative",
};

/** The kind each component decorator makes; `FileRedactor` and `FileTranscriber` are abstract classes, not decorators. */
export const KIND_OF_DECORATOR: Readonly<Record<ComponentDecoratorName, ComponentKind>> = {
  Application: ComponentKind.Application,
  Workflow: ComponentKind.Workflow,
  WorkflowStart: ComponentKind.WorkflowStart,
  WorkflowFinish: ComponentKind.WorkflowFinish,
  Agent: ComponentKind.Agent,
  Injectable: ComponentKind.Injectable,
  Tool: ComponentKind.Tool,
  Action: ComponentKind.Action,
  Router: ComponentKind.Router,
  Channel: ComponentKind.Channel,
  ToolApproval: ComponentKind.ToolApproval,
  ExternalTask: ComponentKind.ExternalTask,
  ChannelSelector: ComponentKind.ChannelSelector,
  ChannelInterpreter: ComponentKind.ChannelInterpreter,
  ChannelListener: ComponentKind.ChannelListener,
  HttpAuthenticator: ComponentKind.HttpAuthenticator,
  ControlPlaneAuthenticator: ComponentKind.ControlPlaneAuthenticator,
  Mesh: ComponentKind.Mesh,
  FilePolicy: ComponentKind.FilePolicy,
  InputGuardrail: ComponentKind.Guardrail,
  OutputGuardrail: ComponentKind.Guardrail,
  ToolInterceptor: ComponentKind.ToolInterceptor,
  PiiPolicy: ComponentKind.PiiPolicy,
  Judge: ComponentKind.Judge,
  Arbiter: ComponentKind.Arbiter,
  Memory: ComponentKind.Memory,
  Budget: ComponentKind.Budget,
  HealthCheck: ComponentKind.HealthCheck,
  Schedule: ComponentKind.Schedule,
  Observer: ComponentKind.Observer,
  WorkingCalendar: ComponentKind.WorkingCalendar,
  DatabaseStorage: ComponentKind.DatabaseStorage,
  ClusterStorage: ComponentKind.ClusterStorage,
  ObjectStorage: ComponentKind.ObjectStorage,
  ModelProvider: ComponentKind.ModelProvider,
  McpServer: ComponentKind.McpServer,
  McpEndpoint: ComponentKind.McpEndpoint,
  Rag: ComponentKind.Rag,
  RagReranker: ComponentKind.RagReranker,
  A2AAgent: ComponentKind.A2AAgent,
  A2AEndpoint: ComponentKind.A2AEndpoint,
  EvalSuite: ComponentKind.EvalSuite,
};

/** The abstract classes whose subclasses are components with no decorator (decision 61). */
export const SUBCLASS_KINDS: Readonly<Record<string, ComponentKind>> = {
  FileRedactor: ComponentKind.FileRedactor,
  FileTranscriber: ComponentKind.FileTranscriber,
};
