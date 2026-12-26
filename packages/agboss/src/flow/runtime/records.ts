/**
 * What an execution keeps of its data, as plain JSON (#270 S5, #271 S11): one record per slot of
 * the path scope, keyed by the slot (`OfferDraftDto`, `list:CompanyScoreDto`).
 * A record is rebuilt into a tracked DTO on read from the registries (producer by `name`, variant
 * by DTO class name), so it survives a serialising checkpointer.
 */

/**
 * What kind of component there is (#268 S93, #1324): one enum for the graph's nodes, the records
 * and the decorators. Each value is the kebab-case name of the decorator, the suffix of the
 * component's `name` (`ExternalTask = "external-task"`); it is what an execution record stores.
 */
export enum ComponentKind {
  /** `@Application`. */
  Application = "application",
  /** `@Workflow`: the workflow itself, or a child workflow's node (#263). */
  Workflow = "workflow",
  /** `@WorkflowStart`. */
  WorkflowStart = "workflow-start",
  /** `@WorkflowFinish`. */
  WorkflowFinish = "workflow-finish",
  /** `@Agent`. */
  Agent = "agent",
  /** `@Action`. */
  Action = "action",
  /** `@Router`, by model or by code. */
  Router = "router",
  /** `@Arbiter` (#279). */
  Arbiter = "arbiter",
  /** `@Tool`. */
  Tool = "tool",
  /** `@ToolInterceptor`. */
  ToolInterceptor = "tool-interceptor",
  /** `@ToolApproval`. */
  ToolApproval = "tool-approval",
  /** `@ExternalTask`: a step that pauses on a channel for a person's answer (#659). */
  ExternalTask = "external-task",
  /** `@Channel`. */
  Channel = "channel",
  /** `@ChannelSelector`. */
  ChannelSelector = "channel-selector",
  /** `@WorkingCalendar`. */
  WorkingCalendar = "working-calendar",
  /** `@ChannelListener`. */
  ChannelListener = "channel-listener",
  /** `@ChannelInterpreter` (#267 PR 3). */
  ChannelInterpreter = "channel-interpreter",
  /** `@Memory` (#1303). */
  Memory = "memory",
  /** `@Rag`: a knowledge base. */
  Rag = "rag",
  /** `@RagReranker`. */
  RagReranker = "rag-reranker",
  /** `@InputGuardrail` / `@OutputGuardrail` (#120). */
  Guardrail = "guardrail",
  /** `@Injectable`. */
  Injectable = "injectable",
  /** `@PiiPolicy` (#120). */
  PiiPolicy = "pii-policy",
  /** `@FilePolicy`. */
  FilePolicy = "file-policy",
  /** `@FileRedactor`. */
  FileRedactor = "file-redactor",
  /** `@FileTranscriber`. */
  FileTranscriber = "file-transcriber",
  /** `@Judge`. */
  Judge = "judge",
  /** `@EvalSuite`. */
  EvalSuite = "eval-suite",
  /** `@Budget` (#261). */
  Budget = "budget",
  /** `@ModelProvider`. */
  ModelProvider = "model-provider",
  /** `@DatabaseStorage`. */
  DatabaseStorage = "database-storage",
  /** `@ClusterStorage`. */
  ClusterStorage = "cluster-storage",
  /** `@ObjectStorage`. */
  ObjectStorage = "object-storage",
  /** `@Mesh`. */
  Mesh = "mesh",
  /** `@HttpAuthenticator`. */
  HttpAuthenticator = "http-authenticator",
  /** `@ControlPlaneAuthenticator`. */
  ControlPlaneAuthenticator = "control-plane-authenticator",
  /** `@Observer`. */
  Observer = "observer",
  /** `@HealthCheck`. */
  HealthCheck = "health-check",
  /** `@Schedule` (#1615). */
  Schedule = "schedule",
  /** `@McpServer`. */
  McpServer = "mcp-server",
  /** `@McpEndpoint`. */
  McpEndpoint = "mcp-endpoint",
  /** `@A2AAgent`. */
  A2AAgent = "a2a-agent",
  /** `@A2AEndpoint`. */
  A2AEndpoint = "a2a-endpoint",
}

/**
 * A component as an execution record names it: by its `name`, never by its class (Q42), with its
 * join keys (#268 S93) — its kind and the hashes `agboss describe --json` gives for it, so a trace
 * or a record joins the declarative snapshot: `promptHash` of what its model is told (an agent's
 * instructions, a model router's prompt and routes), `schemaHash` of what it reads and writes (its
 * `input` fields and its `output`, each DTO by its JSON Schema). `undefined` when it has none.
 */
export interface ComponentRecord<TName extends string = string> {
  /** Its `name` (`clerk-agent`). */
  readonly name: TName;
  /** What it is: its decorator. */
  readonly kind: ComponentKind;
  /** The hash of the text its model is told; `undefined` for a component without a model. */
  readonly promptHash: string | undefined;
  /** The hash of what it reads and writes; `undefined` when it declares neither. */
  readonly schemaHash: string | undefined;
}

/** A record of a component without hashes: a budget, or a name the workflow does not know. */
export const bareRecordOf = (name: string, kind: ComponentKind): ComponentRecord => ({
  name,
  kind,
  promptHash: undefined,
  schemaHash: undefined,
});

/** A record as plain data: a step's component without its class. */
export const plainRecordOf = ({
  name,
  kind,
  promptHash,
  schemaHash,
}: ComponentRecord): ComponentRecord => ({ name, kind, promptHash, schemaHash });

/** One element of a `listOf(…)` value: its class and the value (#271 S11, 2026-10-17). */
export interface VariantElement {
  readonly variant: string;
  readonly value: unknown;
}

/** The current value of one slot of the path scope. */
export interface ScopeValueRecord {
  /** `${nodeId}:${visitNumber}/${slot}` — deterministic, the same in tests and after a resume. */
  readonly valueId: string;
  readonly slot: string;
  /** The `name` of the component that gave the value. */
  readonly producer: string;
  /**
   * A list a join gathered from several components (#273): the `name` of each element's producer,
   * in the list's order. Absent when one component gave every element.
   */
  readonly elementProducers?: readonly string[];
  /** The DTO class name of a `oneOf` value. */
  readonly variant?: string;
  /** The value; a list slot holds an array (of `VariantElement`s for `listOf(…)`). */
  readonly value: unknown;
  /**
   * The `valueId`s the producer read when it built the value (#271 rule 3): its `input` fields, or
   * every current value for an agent without `input`. A renewal of one of them outdates the value.
   */
  readonly builtFrom: readonly string[];
}

/** Why a value left the scope (#271 S11). */
export enum OutdatedReason {
  /** A newer value was written into its slot. */
  Replaced = "replaced",
  /** It was built from a value that was outdated. */
  BuiltFromReplaced = "built-from-replaced",
}

/** How a value was outdated: the root trigger of the cascade (the new value) and why. */
export interface OutdatedMark {
  /** The `valueId` of the new value that started the cascade, whatever path reached this one. */
  readonly byValueId: string;
  readonly reason: OutdatedReason;
}

/** A value moved out of the scope by the outdating step (S11): append-only, never read again. */
export interface OutdatedValueRecord extends ScopeValueRecord {
  readonly outdated: OutdatedMark;
}

/** A value of the scope named without its contents (observer events, S12). */
export interface ScopeValueReference {
  readonly valueId: string;
  readonly slot: string;
  readonly producer: string;
}

/** An outdated value named without its contents, with why it was outdated. */
export interface OutdatedValueReference extends ScopeValueReference {
  readonly reason: OutdatedReason;
}

/** The path scope of one execution: the current record of each slot. */
export type ScopeRecords = Readonly<Record<string, ScopeValueRecord>>;

/** The `valueId` of a slot written at a node's visit. */
export const valueIdOf = (nodeId: string, visitNumber: number, slot: string): string =>
  `${nodeId}:${String(visitNumber)}/${slot}`;
