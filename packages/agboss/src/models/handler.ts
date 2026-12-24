import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ProviderFetch } from "./calls/model-call.js";
import type { BaseChatModel } from "../langchain-adapter/models.js";
import type { ResolvedModelSettings } from "../config/types.js";
import type { Clock } from "../infrastructure/clock.js";
import type { DecisionQuestions, DecisionState } from "../llm/decisions.js";
import type { ModelCapabilities } from "./capabilities.js";
import type { PromptCaching } from "./prompt-caching.js";
import type { Reasoning } from "./reasoning.js";
import type {
  ModelProviderRequest,
  ModelProviderResponse,
  ModelProviderStream,
} from "./transport/transport.js";

/**
 * How a provider is reached: its base URL, key (when it has one) and HTTP client. A transport
 * provider's (#385) has neither base URL (`""`) nor key; its `fetch` still runs under its policies.
 */
export interface ProviderConnection {
  readonly provider: string;
  readonly baseUrl: string;
  readonly apiKey: string | undefined;
  /** Headers its driver adds to every request (#1313), references resolved; none for the older providers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The driver's further settings (`settings.parameters`) read from the process; none for a driver without. */
  readonly parameters?: Readonly<Record<string, string>>;
  /** The driver's further secrets (`settings.secrets`) read from the process; none for a driver without (#1618). */
  readonly secrets?: Readonly<Record<string, string>>;
  /**
   * The process's variables (`AWS_WEB_IDENTITY_TOKEN_FILE`, `IDENTITY_ENDPOINT`, …): what a driver whose
   * workload signs with its own role looks its identity up in (#1618). Never printed.
   */
  readonly environment?: NodeJS.ProcessEnv;
  /** The application's runtime clock (retry waits, a token's expiry); absent: the system's. */
  readonly clock?: Clock;
  /** The framework's log: what a driver says once (review 0.1.4 M-5: no credentials at all). Absent: nothing. */
  readonly log?: FrameworkLog;
  /**
   * The raw transport, with none of the provider's timeout, retries, rate limit or breaker: a driver's credential
   * and token requests only (#1618), which have their own timeouts and must never open a model's breaker.
   */
  readonly send: ProviderFetch;
  /** `fetch` with the provider's timeout, retry policy and circuit breaker. */
  readonly fetch: typeof fetch;
  /**
   * The driver read in an answer that `credential` was refused, where no status says so (Google's 400s): a secret a cloud store
   * rotates is fetched again (#1619). A 401 is told by the transport itself.
   */
  readonly credentialRefused?: (credential: string) => void;
  /**
   * What the secrets of the driver — its key, its further ones, those in its headers — hold now: a driver whose answer the
   * transport cannot scrub (Bedrock's binary stream) takes them out of the errors it reads (#1619).
   */
  readonly secretValues?: () => readonly string[];
}

/** A chat model request: the settings with reasoning and caching resolved over the provider's own. */
export interface ChatRequest {
  readonly settings: ResolvedModelSettings;
  readonly reasoning: Reasoning;
  readonly promptCaching: PromptCaching;
  readonly connection: ProviderConnection;
}

/**
 * What a provider's `decide` is asked (#1313): the decision model, what is decided about, and the
 * questions (choice, yes/no, score). Vendor-neutral: the provider puts it on its own wire.
 */
export interface ModelProviderDecisionRequest {
  readonly model: string;
  /** What the decision is made about: a text, a JSON object, or text and image parts. */
  readonly state: DecisionState;
  readonly questions: DecisionQuestions;
}

/**
 * The contract of a model provider (`@ModelProvider` class) that makes its own calls: `complete`
 * (and `stream`) for chat, `decide` for decisions, `capabilities` for what each model supports. A
 * driver provider (`OpenAiCompatibleDriver`, `OpenRouterDriver`, `DecisionsDriver`) speaks its
 * protocol itself and its class has none of these. Every policy of the gateway runs around them.
 */
export interface ModelProviderHandler {
  /** One decision (a router, guardrail, judge or interpreter on a decision model): the answers by question id. */
  readonly decide?: (request: ModelProviderDecisionRequest) => Promise<unknown>;
  /**
   * A custom transport (#385): one chat call, made by the class itself (an SDK, a gateway). Throw
   * `ModelProviderFailureError` to say what failed (a 429, a timeout, a server error).
   */
  readonly complete?: (request: ModelProviderRequest) => Promise<ModelProviderResponse>;
  /**
   * The same call, streamed (#1011): the text chunks as they come and the call's `result` (its
   * usage, cost and finish reason, #1311). Optional; a provider without it keeps its answer as one
   * `StreamEventKind.TextDelta` event at the end. Used for a call with no
   * tools bound — a text stream carries no tool call, so a call with tools goes through `complete`.
   */
  readonly stream?: (request: ModelProviderRequest) => ModelProviderStream;
  /**
   * `undefined` = the provider does not serve this model (`model.unknown-model`). A transport
   * provider without it is not checked against its models' capabilities.
   */
  readonly capabilities?: (model: string) => Promise<ModelCapabilities | undefined>;
}

/** What of a provider's routing no endpoint of a model can serve (#395 PR 6): the setting, what exists. */
export interface RoutingProblem {
  /** The routing setting that cannot be met: `provider.only: fireworks`. */
  readonly value: string;
  /** The model's endpoints as the provider lists them. */
  readonly supported: string;
}

/** What an embedding is for (#1519): a search query, or a document of the index — a model may embed them apart. */
export type EmbeddingTask = "query" | "document";

/** One batch of texts an embeddings driver is asked to embed (#1519), vendor-neutral. */
export interface ModelEmbeddingRequest {
  readonly model: string;
  /** The texts, in order: one vector each, in the same order. */
  readonly texts: readonly string[];
  /** The length of every vector asked for (a model with Matryoshka dimensions); absent: the model's own. */
  readonly dimensions?: number | undefined;
  readonly taskType?: EmbeddingTask | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** A batch as a driver's handler is asked: the request and how the provider is reached. */
export interface DriverEmbeddingRequest extends ModelEmbeddingRequest {
  readonly connection: ProviderConnection;
}

/** What an embeddings driver answered (#1519): one vector per text and the tokens it read. */
export interface EmbeddingAnswer {
  readonly vectors: readonly Float32Array[];
  /** The input tokens the API reported; when it reports none, an estimate (one token per three UTF-8 bytes of each text, rounded up). */
  readonly inputTokens: number;
  /** `inputTokens` is an estimate, in full or in part: the API reported none. */
  readonly isEstimated?: true | undefined;
  /** The model's own version, when the API names it (`model` of an OpenAI answer). */
  readonly modelVersion?: string | undefined;
}

/** A decision as a driver's handler is asked: the request and how the provider is reached. */
export interface DriverDecisionRequest extends ModelProviderDecisionRequest {
  readonly connection: ProviderConnection;
}

/**
 * What a driver's handler (#1313) speaks over a connection: a chat model (`chat`), decisions
 * (`decide`), the models it serves (`capabilities`), the host routing no endpoint serves
 * (`routingProblems`). Internal: a driver is built by `OpenAiCompatibleDriver` and the others; a
 * custom provider class is a `ModelProviderHandler`.
 */
export interface ProviderHandler extends Omit<ModelProviderHandler, "decide" | "capabilities"> {
  readonly chat?: (request: ChatRequest) => BaseChatModel;
  readonly decide?: (request: DriverDecisionRequest) => Promise<unknown>;
  /** One batch of texts embedded (#1519): an embeddings driver's. */
  readonly embed?: (request: DriverEmbeddingRequest) => Promise<EmbeddingAnswer>;
  readonly capabilities?: (
    model: string,
    connection: ProviderConnection,
  ) => Promise<ModelCapabilities | undefined>;
  /**
   * What of the provider's host routing no endpoint of `model` can serve (#395 PR 6: OpenRouter's
   * pinned hosts and quantizations) — asked only by `agboss gate check --models`, over the network.
   */
  readonly routingProblems?: (
    model: string,
    connection: ProviderConnection,
  ) => Promise<readonly RoutingProblem[]>;
}
