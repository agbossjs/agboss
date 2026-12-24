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
import type { BedrockEmbeddingsHandler } from "./bedrock-embeddings.js";
import type { BedrockHandler, BedrockProtocol } from "./bedrock-handler.js";

/**
 * The handlers a Bedrock driver makes (#1618): the ones that speak Converse and InvokeModel (their wire,
 * their SigV4 signer, their credential chain) load on the first call, so the root import of the package
 * does not load what no application uses — the module budget of `tests/public-api/side-effects.test.ts`
 * counts what the root loads. One real handler for each, so the models it makes share one credential source.
 */
export class LazyBedrockHandler implements ProviderHandler {
  #real: Promise<BedrockHandler> | undefined;

  constructor(private readonly protocol: BedrockProtocol) {}

  #load(): Promise<BedrockHandler> {
    this.#real ??= lazyLoad(import("./bedrock-handler.js")).then(
      (module) => new module.BedrockHandler(this.protocol),
    );
    return this.#real;
  }

  /** A chat model that is the real one on its first call. */
  chat(request: ChatRequest): BaseChatModel {
    const { settings, connection, reasoning } = request;
    return new LazyChatModel(new LateModel(async () => (await this.#load()).chat(request)), {
      ls_provider: connection.provider,
      ls_model_type: "chat",
      ls_model_name: settings.model,
      ls_temperature: wireTemperatureOf("bedrock", settings, reasoning),
      ls_max_tokens: settings.maxTokens,
    });
  }

  async capabilities(model: string): Promise<ModelCapabilities | undefined> {
    return await (await this.#load()).capabilities(model);
  }
}

/** The embeddings handler of a Bedrock driver, loaded on its first call. */
export class LazyBedrockEmbeddingsHandler implements ProviderHandler {
  #real: Promise<BedrockEmbeddingsHandler> | undefined;

  constructor(
    private readonly protocol: BedrockProtocol,
    private readonly knownModels: readonly string[] | undefined,
    private readonly normalize: boolean,
  ) {}

  #load(): Promise<BedrockEmbeddingsHandler> {
    this.#real ??= lazyLoad(import("./bedrock-embeddings.js")).then(
      (module) =>
        new module.BedrockEmbeddingsHandler(this.protocol, this.knownModels, this.normalize),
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
