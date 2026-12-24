import type { BaseChatModel } from "../../langchain-adapter/models.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import type { ModelCapabilities } from "../capabilities.js";
import type {
  ChatRequest,
  DriverEmbeddingRequest,
  EmbeddingAnswer,
  ProviderHandler,
} from "../handler.js";
import { wireTemperatureOf } from "../sampling.js";
import { LateModel } from "../late-model.js";
import { LazyChatModel } from "../lazy-chat-model.js";
import type { AzureEmbeddingsHandler } from "./azure-embeddings.js";
import type { AzureHandler, AzureProtocol } from "./azure-handler.js";

/**
 * The handlers an Azure OpenAI driver makes (#1618): the ones that speak the wire (and exchange Entra
 * tokens) load on the first call, so the root import of the package does not load what no application uses
 * (the module budget of `tests/public-api/side-effects.test.ts`). One real handler for each, so the models
 * it makes share one token source.
 */
export class LazyAzureHandler implements ProviderHandler {
  #real: Promise<AzureHandler> | undefined;

  constructor(private readonly protocol: AzureProtocol) {}

  #load(): Promise<AzureHandler> {
    this.#real ??= lazyLoad(import("./azure-handler.js")).then(
      (module) => new module.AzureHandler(this.protocol),
    );
    return this.#real;
  }

  chat(request: ChatRequest): BaseChatModel {
    const { settings, connection, reasoning } = request;
    return new LazyChatModel(new LateModel(async () => (await this.#load()).chat(request)), {
      ls_provider: connection.provider,
      ls_model_type: "chat",
      ls_model_name: settings.model,
      ls_temperature: wireTemperatureOf("azure-openai", settings, reasoning),
      ls_max_tokens: settings.maxTokens,
    });
  }

  async capabilities(model: string): Promise<ModelCapabilities | undefined> {
    return await (await this.#load()).capabilities(model);
  }
}

/** The embeddings handler of an Azure driver, loaded on its first call. */
export class LazyAzureEmbeddingsHandler implements ProviderHandler {
  #real: Promise<AzureEmbeddingsHandler> | undefined;

  constructor(
    private readonly protocol: AzureProtocol,
    private readonly knownModels: readonly string[] | undefined,
  ) {}

  #load(): Promise<AzureEmbeddingsHandler> {
    this.#real ??= lazyLoad(import("./azure-embeddings.js")).then(
      (module) => new module.AzureEmbeddingsHandler(this.protocol, this.knownModels),
    );
    return this.#real;
  }

  async embed(request: DriverEmbeddingRequest): Promise<EmbeddingAnswer> {
    const handler = await this.#load();
    return await handler.embed(request);
  }

  async capabilities(model: string): Promise<ModelCapabilities | undefined> {
    return await (await this.#load()).capabilities(model);
  }
}
