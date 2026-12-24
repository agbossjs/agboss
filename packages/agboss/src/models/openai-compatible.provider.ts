import { temperatureOf } from "./sampling.js";
import type { BaseChatModel } from "../langchain-adapter/models.js";
import type { ChatOpenAI } from "../langchain-adapter/openai.js";
import { loadChatOpenAI, loadedChatOpenAI } from "../langchain-adapter/openai.js";
import { LateModel } from "./late-model.js";
import { LazyChatModel } from "./lazy-chat-model.js";
import type { ModelCapabilities } from "./capabilities.js";
import type { ChatRequest, ProviderConnection, ProviderHandler } from "./handler.js";
import { ModelListCache, type ModelEntry } from "./model-list.js";
import { CacheRetention, type PromptCaching } from "./prompt-caching.js";
import type { Reasoning } from "./reasoning.js";
import { completionFetch } from "./answered-fetch.js";
import { usageOnceFetch } from "./usage-once.js";
import { wireHeadersOf } from "./wire-headers.js";
import { wireFetch, type CacheControl, type WirePlan } from "./wire.js";

/** No provider-specific request fields: only `{}` fits. */
export type NoRequestFields = Readonly<Record<string, never>>;

/** What a provider's caching plan is made from. */
export interface CachingRequest {
  readonly caching: PromptCaching;
  readonly model: string;
}

/** `key` as a bearer, refused without quoting it when a header cannot carry it. */
const bearerOf = (key: string, who: string): string =>
  wireHeadersOf({ authorization: `Bearer ${key}` }, who).get("authorization") ?? "";

export const EPHEMERAL: CacheControl = { type: "ephemeral" };

/**
 * What a driver's handler speaks to an OpenAI-compatible server (internal; the public form is
 * `OpenAiCompatibleDriver`). `TFields` types its own request fields: a subclass sets
 * `override readonly requestFields: TFields = { … }` and a typo there is a compile error. Reasoning
 * and caching are sent in OpenAI's form (`reasoning_effort`, `prompt_cache_key`,
 * `prompt_cache_retention`); a subclass with another dialect overrides `reasoningFields` / `cachingPlan`.
 */
export abstract class OpenAiCompatibleProvider<
  TFields extends object = NoRequestFields,
> implements ProviderHandler {
  abstract readonly requestFields: TFields;
  private readonly models = new ModelListCache();

  /**
   * The chat client. Inside an application it is the OpenAI client itself (assembly loads it, #956);
   * a `chat()` made before anything loaded it is a lazy model, the client's own on its first call.
   */
  chat(request: ChatRequest): BaseChatModel {
    const { settings, connection } = request;
    const clientOf = (Client: typeof ChatOpenAI): ChatOpenAI =>
      new Client({
        // the client lives as long as the application: the key and the headers of the moment go in by `liveHeadersFetch`
        apiKey: "none",
        model: settings.model,
        temperature: temperatureOf(settings),
        maxTokens: settings.maxTokens,
        // the provider's client owns timeouts and retries (its retry policy and circuit breaker)
        maxRetries: 0,
        // a streamed call (the run has `onStream`, #1005) reports its real usage, so budgets stay exact
        streamUsage: true,
        configuration: {
          baseURL: connection.baseUrl,
          // a streamed answer's usage once (#1231), whatever a subclass reads of the answers: the
          // client's fetch is the one boundary every copy of the client LangChain makes keeps
          fetch: completionFetch(
            usageOnceFetch(
              this.responseFetch(
                wireFetch(
                  this.wirePlanOf(request),
                  this.liveHeadersFetch(connection),
                  connection.provider,
                ),
              ),
            ),
            connection.provider,
          ),
        },
      });
    const loaded = loadedChatOpenAI();
    if (loaded !== undefined) return clientOf(loaded);
    return new LazyChatModel(new LateModel(async () => clientOf(await loadChatOpenAI())), {
      ls_provider: connection.provider,
      ls_model_type: "chat",
      ls_model_name: settings.model,
      ls_temperature: temperatureOf(settings),
      ls_max_tokens: settings.maxTokens,
    });
  }

  /** The connection's `fetch` with its key and headers read for each request (#1619): a rotated one is the next request's. */
  private liveHeadersFetch(connection: ProviderConnection): typeof fetch {
    return async (input, init) => {
      const { apiKey } = connection;
      const headers = new Headers(init?.headers);
      const live = wireHeadersOf(this.headersOf(connection), connection.provider);
      if (apiKey !== undefined) headers.set("authorization", bearerOf(apiKey, connection.provider));
      // a driver's own headers win, its authorization too
      live.forEach((value, name) => {
        headers.set(name, value);
      });
      return await connection.fetch(input, { ...init, headers });
    };
  }

  /** Everything this provider adds to a request of `request`'s model. */
  wirePlanOf(request: Pick<ChatRequest, "settings" | "reasoning" | "promptCaching">): WirePlan {
    const caching = this.cachingPlan({
      caching: request.promptCaching,
      model: request.settings.model,
    });
    return {
      ...caching,
      fields: {
        ...this.wireFieldsOf(this.requestFields),
        ...this.reasoningFields(request.reasoning),
        ...caching.fields,
      },
    };
  }

  /** Headers every request carries; a driver's own come from its connection. */
  protected headersOf(connection: ProviderConnection): Readonly<Record<string, string>> {
    return { "X-Title": "AGBoss", ...connection.headers };
  }

  /** The client's fetch as answers come back; a subclass may read more of them (OpenRouter's host). */
  protected responseFetch(send: typeof fetch): typeof fetch {
    return send;
  }

  /** The provider's request fields as they go on the wire; a subclass may rename or reshape them. */
  protected wireFieldsOf(fields: TFields): Readonly<Record<string, unknown>> {
    return Object.fromEntries(Object.entries(fields));
  }

  /** OpenAI's `reasoning_effort`; a budget is not part of OpenAI's API (the startup check says so). */
  protected reasoningFields(reasoning: Reasoning): Readonly<Record<string, unknown>> {
    if (reasoning.kind === "off") return { reasoning_effort: "none" };
    return reasoning.effort === undefined ? {} : { reasoning_effort: reasoning.effort };
  }

  /** OpenAI caches automatically: a key routes requests to one cache, `24h` keeps it a day. */
  protected cachingPlan({ caching }: CachingRequest): WirePlan {
    if (caching.kind === "off") return { fields: {}, cacheMarkers: [], cacheControl: EPHEMERAL };
    return {
      fields: {
        ...(caching.key === undefined ? {} : { prompt_cache_key: caching.key }),
        ...(caching.retention === CacheRetention.OneDay ? { prompt_cache_retention: "24h" } : {}),
      },
      cacheMarkers: [],
      cacheControl: EPHEMERAL,
    };
  }

  async capabilities(
    model: string,
    connection: ProviderConnection,
  ): Promise<ModelCapabilities | undefined> {
    const entry = await this.models.entryOf(model, connection);
    return entry === undefined ? undefined : this.capabilitiesOf(entry);
  }

  /** A plain `/models` entry declares nothing beyond the model's existence. */
  protected capabilitiesOf(entry: ModelEntry): ModelCapabilities {
    return { model: entry.id };
  }
}
