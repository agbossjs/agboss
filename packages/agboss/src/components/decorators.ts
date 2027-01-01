import { recordOptionKeys } from "./option-keys.js";
import { declaringFile } from "./call-site.js";
import {
  CHANNEL_KEYS,
  INJECTABLE_KEYS,
  MCP_SERVER_KEYS,
  RAG_KEYS,
  TOOL_KEYS,
} from "./decorator-options.js";
import type { McpServerConfig } from "../config/mcp-server-config.js";
import type { EmptyIndexPolicy, RagScope } from "../rag/types.js";
import type { RagSource } from "../rag/rag-source.js";
import type { RagRetrievalPolicy } from "../rag/retrieval-policy.js";
import type { DtoClass } from "../dto/types.js";
import type { Bytes, Milliseconds } from "../units/index.js";
import type { Class, ResolvedAll, Token } from "./injection.js";
import type { McpServerClient, ServerTools } from "./mcp-client.js";
import { recordComponent } from "./metadata.js";
import type { DecisionModel } from "./decision-model.js";
import type { StepEffectOptions } from "./step-effect.js";
import type { ExternalEffectOptions, ServiceEffectOptions } from "./service-effect.js";
import { recordInjectAs, type InjectAs, type PortInstances } from "./injection.js";
import type { ToolRefusal } from "../tools/index.js";

/**
 * The shape of a tool (`@Tool`): `execute(input)` returns its output DTO, or a promise
 * of it — or declines the call with `ToolRefusal.of({ reason, guide? })` (#1527), returned or thrown.
 * `@Tool({ input, output })` checks the method against its DTOs, so a tool class needs no
 * `implements`. `execute` gets only its input; the execution it runs in comes through
 * `deps: [ExecutionContext]` (#280).
 */
export interface ToolHandler<TInput, TOutput> {
  execute: (input: TInput) => TOutput | ToolRefusal | Promise<TOutput | ToolRefusal>;
  /**
   * What a dry run (#1620, ADR-0046) answers instead of `execute` for a tool that is not read-only:
   * it may query live `"reads"` services and writes nothing (`[effect.simulate-writes]`, and the
   * runtime refuses a write in it). Its result is checked against `output`.
   */
  simulate?: (input: TInput) => TOutput | ToolRefusal | Promise<TOutput | ToolRefusal>;
}

/**
 * A sibling tool a tool's model should prefer, and when (#1527): `{ tool: ReadFileTool, when:
 * "reading a file" }` — read by its model after the tool's description; the sibling must be in the
 * `tools` of every `@Agent` that lists this tool (`[tool.missing-preferred-tool]`). `tool` is a class,
 * or a thunk of one declared below (`() => ReadFileTool`).
 */
export interface PreferredToolLink {
  /** The sibling: a `@Tool` or an `@ExternalTask` class, or a thunk of one declared below. */
  readonly tool: AgentToolClass | (() => AgentToolClass);
  /** When to prefer it, in the developer's words: "reading a file". */
  readonly when: string;
}

/** `@Tool` classes: the ones with a `ToolHandler`-shaped `execute`. */
export type ToolHandlerClass = Class<ToolHandler<never, unknown>>;

/**
 * An `@ExternalTask` an agent asks through its tool loop (#712): a class with no `execute` — the
 * task is what its channel's side does, not code of the class. A class that does have `execute` is a
 * tool.
 */
export type ExternalTaskClass = Class<object>;

/** What an agent's `tools: [...]` takes: `@Tool` classes and external tasks (#712). */
export type AgentToolClass = ToolHandlerClass | ExternalTaskClass;

/** A decorator's options as recorded: `deps` always present. */
const withDeps = <O extends { readonly deps?: readonly Token[] }>(options: O) => ({
  ...options,
  deps: options.deps ?? [],
});

/** The options of `@Tool` but its `effect` statement (#1459). */
export interface ToolBaseOptions<
  In extends DtoClass,
  Out extends DtoClass,
  D extends readonly Token[],
> {
  readonly name: string;
  readonly description: string;
  /** The `@ToolApproval` this tool's calls wait for (#1307); none: its calls run without a pause. */
  readonly approval?: Class;
  /** How long one call may run, with units: `timeout: seconds(5)` (default 30 s), at most 24 hours (`[limits.timeout-invalid]`, #1141). */
  readonly timeout?: Milliseconds;
  /**
   * What a model reads of one result at most, in bytes of UTF-8: `maxResultSize: kilobytes(256)`
   * (#336) — longer is cut with a marker; default `defaults.tools.maxResultSize`, else 128 KB.
   */
  readonly maxResultSize?: Bytes;
  /**
   * `@ToolInterceptor` classes of this tool's calls (#384), after its application's, workflow's and
   * agent's: lists add up.
   */
  readonly toolInterceptors?: readonly Class[];
  /** Inherited tool interceptors removed for this tool's calls (#384). */
  readonly excludeToolInterceptors?: readonly Class[];
  /**
   * The tool's own words per top-level field of its input (#1527), read after that parameter's
   * description — a shared input DTO keeps its own `prompt`s, nothing is cloned. A key that is no
   * field of `input` does not compile (`[tool.unknown-parameter-prompt]` for a JavaScript caller).
   */
  readonly parameterPrompts?: Readonly<Partial<Record<keyof InstanceType<In> & string, string>>>;
  /** Sibling tools its model should prefer, each with when (#1527); each must be bound beside it. */
  readonly preferInstead?: readonly PreferredToolLink[];
  readonly input: In;
  readonly output: Out;
  /** Constructor dependencies, in order; checked against the constructor by the compiler. */
  readonly deps?: D;
}

/**
 * The options of `@Tool`. `effect` is required (#1459): `"read-only"` (it changes nothing outside;
 * what an agent of a direct-reply A2A skill may call, `[a2a.message-skill-tool]`), `"idempotent"`
 * (every write goes through `Idempotency`) or `"at-least-once"` with a `reason` (a repeat after a
 * takeover or a timeout is accepted). `agboss check` verifies it against what the tool reaches.
 */
export type ToolOptions<
  In extends DtoClass,
  Out extends DtoClass,
  D extends readonly Token[],
> = ToolBaseOptions<In, Out, D> & StepEffectOptions & ToolModelCallsOptions<D>;

/**
 * `maxModelCalls` of a tool (#1462): a whole number from 1 — how many decisions one call of the tool
 * may ask — required of a tool that injects `DecisionModel` (`[limits.max-model-calls-required]`),
 * and not taken by one that does not.
 */
export type ToolModelCallsOptions<D extends readonly Token[]> = [
  Extract<D[number], typeof DecisionModel>,
] extends [never]
  ? { readonly maxModelCalls?: never }
  : { readonly maxModelCalls: number };

/** A tool: one class with an `execute` method, dependencies through the constructor. */
export function Tool<
  In extends DtoClass,
  Out extends DtoClass,
  const D extends readonly Token[] = [],
>(options: ToolOptions<In, Out, D>) {
  return <
    C extends new (...args: ResolvedAll<D>) => ToolHandler<InstanceType<In>, InstanceType<Out>>,
  >(
    value: C,
  ): C => {
    recordOptionKeys(value, "Tool", options, TOOL_KEYS);
    // `maxModelCalls` is `number` for a tool that injects `DecisionModel`, `never` for one that does not
    const { maxModelCalls } = options as { readonly maxModelCalls?: number };
    const own: ToolBaseOptions<In, Out, D> & StepEffectOptions = options;
    recordComponent(value, {
      kind: "tool",
      meta: { ...withDeps(own), ...(maxModelCalls === undefined ? {} : { maxModelCalls }) },
    });
    return value;
  };
}

/** The options of `@Injectable`. */
export type InjectableOptions<
  D extends readonly Token[],
  TPorts extends InjectAs = readonly [],
> = InjectableBaseOptions<D, TPorts> & ServiceEffectOptions;

/** The options of `@Injectable` but its `effect` statement (#1459). */
export interface InjectableBaseOptions<
  D extends readonly Token[],
  TPorts extends InjectAs = readonly [],
> {
  /** Constructor dependencies, in order; checked against the constructor by the compiler. */
  readonly deps?: D;
  /**
   * The abstract ports (#1324) this class is the implementation of: a dependency on `Port` gets
   * it. Checked by the compiler — the class must be assignable to every port. List it in the
   * `services` of the `@Application` (all workflows) or of one `@Workflow` (that workflow only,
   * over the application's).
   */
  readonly injectAs?: TPorts;
}

/** A class the container creates for others (a judge, a client, a store's connection, …). */
export function Injectable<
  const D extends readonly Token[] = [],
  const TPorts extends InjectAs = readonly [],
>(options: InjectableOptions<D, TPorts> = {}) {
  const source = declaringFile();
  return <C extends new (...args: ResolvedAll<D>) => PortInstances<TPorts>>(value: C): C => {
    recordOptionKeys(value, "Injectable", options, INJECTABLE_KEYS);
    recordComponent(value, {
      kind: "injectable",
      meta: {
        deps: options.deps ?? [],
        ...(source === undefined ? {} : { source }),
        ...(options.effect === undefined ? {} : { effect: options.effect }),
        ...(options.reason === undefined ? {} : { reason: options.reason }),
      },
    });
    recordInjectAs(value, options.injectAs);
    return value;
  };
}

/** What `@McpServer` records of its class: the name, the declared tools and the connection. */
export type McpServerOptions<TTools extends ServerTools> = {
  /** Clean identifier of the server (`catalog`, `playwright`): no kind suffix. */
  readonly name: string;
  /** The server tools the application calls, which type the class's `call`. */
  readonly tools: TTools;
  /**
   * What one server tool does when it is not what the server says (#1459): `{ read_file: "reads" }`
   * on a server that `writes-external`. A tool of no entry takes the server's `effect`.
   */
  readonly toolEffects?: Readonly<
    Partial<Record<keyof TTools & string, "reads" | "writes-external" | "writes-idempotent">>
  >;
} & McpServerConfig &
  ExternalEffectOptions;

/**
 * An MCP server the application connects to: its connection and the server tools it calls
 * (`tools`), which type the class's `call` (`extends McpServerClient<typeof tools>`). A tool, an
 * action or a service lists the class in its `deps`; the server is connected when the application
 * starts.
 */
export function McpServer<
  const TTools extends ServerTools,
  const TPorts extends InjectAs = readonly [],
>(options: McpServerOptions<TTools> & { readonly injectAs?: TPorts }) {
  return <C extends new () => McpServerClient<TTools> & PortInstances<TPorts>>(value: C): C => {
    recordOptionKeys(value, "McpServer", options, MCP_SERVER_KEYS);
    const { name, tools, injectAs, effect, reason, toolEffects, ...config } = options;
    recordComponent(value, {
      kind: "mcp-server",
      meta: {
        name,
        config,
        tools,
        ...(effect === undefined ? {} : { effect }),
        ...(reason === undefined ? {} : { reason }),
        ...(toolEffects === undefined
          ? {}
          : { toolEffects: toolEffects as Readonly<Record<string, string>> }),
      },
    });
    recordInjectAs(value, injectAs);
    return value;
  };
}

/** What `@Rag` takes. */
export interface RagOptions<D extends readonly Token[] = readonly Token[]> {
  readonly name: string;
  readonly description: string;
  /** Whose content it serves: one corpus for all, each tenant's, each owner's, or a custom scope. */
  readonly scope: RagScope;
  /** What the agent gets per retrieval. */
  readonly topK: number;
  /** A `@RagReranker` class: fetch its `candidates`, keep `topK`. */
  readonly reranker?: Class;
  /**
   * What a search does when the index of its scope holds no documents at all — not when its documents do not match:
   * `EmptyIndexPolicy.FailStep` (default: `step.rag-index-empty`, they were never loaded) or
   * `EmptyIndexPolicy.Continue` (it finds nothing: a new tenant with no documents yet is legitimate).
   */
  readonly onEmptyIndex?: EmptyIndexPolicy;
  /**
   * The version of the data it serves, bumped when the corpus changes (#863): an eval replay cache
   * keys the step on it. A source that implements `fingerprint()` needs none; one with neither is an
   * unpinned external dependency that an eval never replays.
   */
  readonly version?: string;
  /**
   * The embedding model of its vectors (#1519): served by a `ModelKind.Embeddings` provider of the application
   * — `embeddingProvider`, else the one that serves it (`[model.unserved-embedding-model]`). The source embeds
   * with the injected `Embeddings`; the pipeline charges what it spends to the call, once.
   */
  readonly embeddingModel?: string;
  /** The length of its vectors (a whole number from 1, `[rag.invalid-dimensions]`): asked of the model, checked in every answer. */
  readonly dimensions?: number;
  /** The `@ModelProvider` of `embeddingModel` when the application has several embeddings providers. */
  readonly embeddingProvider?: Class;
  /**
   * How it retrieves (#1551): by words (`{ mode: "lexical" }`, the default), by meaning (`{ mode: "dense", dense:
   * { embeddingModel, dimensions } }`) or both fused (`{ mode: "hybrid", dense, fusion? }`, reciprocal rank fusion
   * by default). Checked at assembly against its source's `static capabilities` (`[rag.unsupported-capability]`,
   * `[rag.invalid-fusion]`); the core embeds the query once and passes `options.queryVector`.
   */
  readonly retrieval?: RagRetrievalPolicy;
  readonly deps?: D;
}

/**
 * A knowledge base: a class extending `RagSource`. `topK` (passages per retrieval, or what the agent
 * keeps after reranking) and `scope` are required — there is no default, so content many readers
 * share is always an explicit choice (`RagScope.Shared`, `Tenant`, `Owner`, `Custom`; else
 * `[rag.scope-required]` at assembly). `reranker` is a `@RagReranker` class (it fetches `candidates`,
 * the reranker keeps `topK`). Agents list it in `rag: [CompanyDocs]`; a `@Tool` or an `@Action`
 * injects it (`deps: [CompanyDocs]`) and calls `search(query)`.
 */
export function Rag<const D extends readonly Token[] = []>(options: RagOptions<D>) {
  return <C extends new (...args: ResolvedAll<D>) => RagSource>(value: C): C => {
    recordOptionKeys(value, "Rag", options, RAG_KEYS);
    recordComponent(value, { kind: "rag", meta: withDeps(options) });
    return value;
  };
}

/** What `@Channel({ … })` takes: the channel's name and description, and its `deps`. */
export interface ChannelOptions<D extends readonly Token[] = readonly Token[]> {
  readonly name: string;
  readonly description?: string;
  /** Constructor dependencies, in order; checked against the constructor by the compiler. */
  readonly deps?: D;
  /** The `@ToolApproval` or `@ExternalTask` this channel serves (#1307): its transport. */
  readonly target: Class;
  /**
   * How long a closed pause of this channel is kept, for duplicate webhook and click detection
   * (#1307): more than the execution lease (30 s).
   */
  readonly ttl: Milliseconds;
  /** How long one call of the channel (`send`, `poll`) may run (#1307); default 30 s. */
  readonly timeout?: Milliseconds;
  /**
   * How often the channel's `poll()` asks its system how a sent, pending pause stands (#1492): at least `seconds(5)`,
   * and the channel has a `poll` method (`[channel.poll-interval-required]`, `[channel.poll-handler-missing]`,
   * `[channel.poll-interval-too-short]`). Left out: the channel is never polled. An outcome's `nextPollIn` overrides it.
   */
  readonly pollInterval?: Milliseconds;
  /**
   * The longest pause between two polls after failures (#1492): a poll that throws or times out is retried after
   * `pollInterval`, twice that, four times, … up to this. Default `max(pollInterval * 4, minutes(10))`; at least `pollInterval`.
   */
  readonly maxPollInterval?: Milliseconds;
}

/**
 * A channel (#267, #1307): the transport of one `@ToolApproval` or `@ExternalTask` — it `send`s a
 * pause to a person or a system, and may hear of what happened to it (`onPause*`). The container
 * creates it with its `deps`; the execution comes through an injected `ExecutionContext`. One
 * instance per application, shared by all workflows.
 */
export function Channel<const D extends readonly Token[] = []>(options: ChannelOptions<D>) {
  // any target's `send` (`ChannelHandler<Target>`): the ask's type is the target's
  return <C extends new (...args: ResolvedAll<D>) => { send(ask: never): unknown }>(
    value: C,
  ): C => {
    recordOptionKeys(value, "Channel", options, CHANNEL_KEYS);
    recordComponent(value, { kind: "channel", meta: withDeps(options) });
    return value;
  };
}

export {
  GuardrailSide,
  InputGuardrail,
  OutputGuardrail,
  type CodeGuardrailTextOptions,
  type GuardrailComputedOptions,
  type GuardrailRefusal,
  type GuardrailTextOptions,
} from "./policy-decorators.js";
