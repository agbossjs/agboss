import type { BaseChatModel } from "../../langchain-adapter/models.js";
import type { GcpAuth } from "../../cloud/auth-descriptors.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import type { ModelCapabilities } from "../capabilities.js";
import type { ChatRequest, ProviderConnection, ProviderHandler } from "../handler.js";
import { LateModel } from "../late-model.js";
import { LazyChatModel } from "../lazy-chat-model.js";
import type { GeminiHandler } from "./gemini-handler.js";

/**
 * The handler a Gemini driver makes (#1518): the one that speaks Gemini (`gemini-handler.ts`, with its wire,
 * its token source and its parts) is loaded on the first call, so the root import of the package does not
 * load a client no application uses — the module budget of `tests/public-api/side-effects.test.ts` counts
 * what the root loads. One real handler for this one, so the models it makes share one token source.
 */
export class LazyGeminiHandler implements ProviderHandler {
  #real: Promise<GeminiHandler> | undefined;

  /** `vertex`: how a Vertex driver signs in (#1618); none: AI Studio, whose API key is the secret. */
  constructor(private readonly vertex: GcpAuth | undefined) {}

  /** The real handler, made once. */
  #load(): Promise<GeminiHandler> {
    this.#real ??= this.#made();
    return this.#real;
  }

  async #made(): Promise<GeminiHandler> {
    const module = await lazyLoad(import("./gemini-handler.js"));
    if (this.vertex === undefined) return new module.GeminiHandler(module.AI_STUDIO);
    const flavour = await lazyLoad(import("./vertex-flavour.js"));
    return new module.GeminiHandler(flavour.vertexFlavourOf(this.vertex));
  }

  /** A chat model that is the real one on its first call. */
  chat(request: ChatRequest): BaseChatModel {
    const { settings, connection } = request;
    return new LazyChatModel(new LateModel(async () => (await this.#load()).chat(request)), {
      ls_provider: connection.provider,
      ls_model_type: "chat",
      ls_model_name: settings.model,
      ls_temperature: settings.temperature,
      ls_max_tokens: settings.maxTokens,
    });
  }

  async capabilities(
    model: string,
    connection: ProviderConnection,
  ): Promise<ModelCapabilities | undefined> {
    return (await this.#load()).capabilities(model, connection);
  }
}
